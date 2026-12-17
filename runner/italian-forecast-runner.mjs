const env = process.env;
const worker = (env.WORKER_URL ?? "").replace(/\/+$/, "");
const dryRun = /^(1|true)$/i.test(env.DRY_RUN ?? "");
const fields = ["wind_speed_10m", "wind_gusts_10m", "wind_direction_10m"];
const baseModels = ["icon_eu", "ecmwf_ifs", "gfs_global"];
const models = [...baseModels, "meteofrance_arpege_europe", "meteofrance_arome_france_hd", "icon_d2"];
const metadataIds = {icon_eu:"dwd_icon_eu", icon_d2:"dwd_icon_d2", gfs_global:"ncep_gfs013"};

async function getJson(url, options = {}) {
  const response = await fetch(url, {...options, signal:options.signal ?? AbortSignal.timeout(25000)});
  if (!response.ok) throw new Error(`${options.method ?? "GET"} ${new URL(url).pathname}: HTTP ${response.status}`);
  return response.json();
}

async function downloadRun(model, run, spots) {
  const params = new URLSearchParams({
    latitude: spots.map(spot => spot.location.lat).join(","),
    longitude: spots.map(spot => spot.location.lon).join(","),
    models:model, run:new Date(run * 1000).toISOString().slice(0,16),
    hourly:fields.join(","), wind_speed_unit:"kn", timezone:"Europe/Rome", forecast_days:"7",
  });
  const rows = await getJson("https://single-runs-api.open-meteo.com/v1/forecast?" + params);
  if (!Array.isArray(rows) || rows.length !== spots.length) throw new Error("Wrong number of spots");
  const feeds = rows.map(({hourly}) => {
    if (!Array.isArray(hourly?.time) || !hourly.time.length ||
        !fields.every(field => hourly[field]?.length === hourly.time.length)) {
      throw new Error("Incomplete Italian hourly forecast");
    }
    return {hourly:{time:hourly.time,...Object.fromEntries(fields.map(field => [field,hourly[field]]))}};
  });
  const hasData = ({hourly}) => hourly.time.some((_, index) =>
    fields.every(field => Number.isFinite(hourly[field][index])));
  const covered = baseModels.includes(model) ? feeds.every(hasData) : feeds.some(hasData);
  if (!covered) throw new Error("Run has no usable data for the required spots");
  return feeds;
}

async function sync() {
  if (!worker) throw new Error("WORKER_URL is missing");
  if (!dryRun && (env.FORECAST_INGEST_TOKEN ?? "").length < 32) throw new Error("Italy ingest token is missing");
  const [current, catalogue] = await Promise.all([
    getJson(worker + "/api/forecast/it", {cache:"no-store"}),
    getJson(worker + "/spots-it.json"),
  ]);
  const spots = catalogue.spots.filter(spot => spot.forecast_ready);
  const feeds = {...current.feeds};
  const modelMeta = {...current.modelMeta};
  const fetchedAt = new Date().toISOString();
  const updated = [];
  for (const model of models) {
    try {
      const id = metadataIds[model] ?? model;
      const metadata = await getJson("https://api.open-meteo.com/data/" + id + "/static/meta.json?check=" + Math.floor(Date.now() / 60000), {
        cache:"no-store", signal:AbortSignal.timeout(6000),
      });
      const advertisedRun = metadata.last_run_initialisation_time;
      if (!Number.isSafeInteger(advertisedRun) || advertisedRun <= 0 ||
          !Number.isFinite(metadata.last_run_availability_time) ||
          metadata.last_run_availability_time * 1000 > Date.now()) continue;
      const storedRun = modelMeta[model]?.last_run_initialisation_time ?? 0;
      // The ECMWF metadata endpoint can lag behind the exact-run archive.
      // Probe the next six-hour cycle once its normal publication lag has passed.
      const nextEcmwfRun = Math.max(advertisedRun,storedRun) + 6 * 3600;
      const run = model === "ecmwf_ifs" && nextEcmwfRun * 1000 <= Date.now() - 6 * 3600000
        ? nextEcmwfRun : advertisedRun;
      if (!dryRun && run <= storedRun) continue;
      // The exact-run endpoint rejects the entire request if any coordinate
      // falls outside the ICON-D2 grid. Reuse coverage from the current feed.
      const supported = model === "icon_d2" && current.spot_ids?.every((id,index) => id === spots[index]?.id)
        ? spots.filter((_,index) => feeds[model]?.[index]?.hourly?.wind_speed_10m?.some(Number.isFinite))
        : spots;
      const requested = supported.length ? supported : spots;
      const downloaded = await downloadRun(model, run, requested);
      const time = downloaded[0].hourly.time;
      const unavailable = {hourly:{time,...Object.fromEntries(fields.map(field => [field,Array(time.length).fill(null)]))}};
      const bySpot = new Map(requested.map((spot,index) => [spot.id,downloaded[index]]));
      feeds[model] = spots.map(spot => bySpot.get(spot.id) ?? unavailable);
      modelMeta[model] = {last_run_initialisation_time:run};
      updated.push(model);
      console.log(`Italy ${model}: downloaded ${new Date(run * 1000).toISOString()}`);
    } catch (error) {
      console.warn(`Italy ${model}: ${error.message}. Keeping the previous forecast.`);
    }
  }
  if (dryRun || !updated.length) {
    console.log(`Italy: ${dryRun ? updated.length + " exact runs downloaded in dry run" : "no new run saved"}.`);
    return;
  }
  const result = await getJson(worker + "/api/forecast/it/ingest", {
    method:"POST",
    headers:{"content-type":"application/json",authorization:"Bearer " + env.FORECAST_INGEST_TOKEN},
    body:JSON.stringify({spot_ids:spots.map(spot=>spot.id),time:fetchedAt,feeds,modelMeta}),
  });
  console.log(`Italy: ${result.stored ? "stored" : "already current"} · ${result.spots} spots · ${result.time}`);
}

sync().catch(error => {
  console.error("Italian forecast sync failed:", error.message);
  process.exitCode = 1;
});
