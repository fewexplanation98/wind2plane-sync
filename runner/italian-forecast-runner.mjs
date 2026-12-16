const env = process.env;
const worker = (env.WORKER_URL ?? "").replace(/\/+$/, "");
const dryRun = /^(1|true)$/i.test(env.DRY_RUN ?? "");
const fields = ["wind_speed_10m", "wind_gusts_10m", "wind_direction_10m"];
const models = ["icon_eu", "ecmwf_ifs", "gfs_global", "meteofrance_arpege_europe", "meteofrance_arome_france_hd", "icon_d2"];

async function getJson(label, url, options = {}) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    console.log(`Italy: ${label} (attempt ${attempt})`);
    let response;
    try {
      response = await fetch(url, {...options, signal:AbortSignal.timeout(25000)});
      if (response.ok) return await response.json();
    } catch (error) {
      if (attempt === 2) throw new Error(`${label}: ${error.message}`);
      continue;
    }
    if (response.status < 500 || attempt === 2) throw new Error(`${label}: HTTP ${response.status}`);
  }
}

async function sync() {
  if (!worker) throw new Error("WORKER_URL is missing");
  if (!dryRun && (env.FORECAST_INGEST_TOKEN ?? "").length < 32) throw new Error("Italy ingest token is missing");
  if (!dryRun) {
    const current = await getJson("read published snapshot", worker + "/api/forecast/it", {cache:"no-store"});
    if (!current.stale && Date.now() - Date.parse(current.time) < 90 * 60000) {
      console.log("Italian forecast is current. No provider request needed.");
      return;
    }
  }

  const catalogue = await getJson("read spot catalogue", worker + "/spots-it.json");
  const spots = catalogue.spots.filter(spot => spot.forecast_ready);
  const params = new URLSearchParams({
    latitude: spots.map(spot => spot.location.lat).join(","),
    longitude: spots.map(spot => spot.location.lon).join(","),
    models: models.join(","), hourly: fields.join(","), wind_speed_unit:"kn",
    timezone:"Europe/Rome", forecast_days:"7",
  });
  const feeds = {};
  for (const batch of [models.slice(0,3),models.slice(3)]) {
    params.set("models",batch.join(","));
    const provider = new URL("/v1/forecast?" + params, env.OPEN_METEO_BASE || "https://api.open-meteo.com");
    const proxy = env.OM_PROXY_URL && new URL(env.OM_PROXY_URL);
    if (proxy) proxy.searchParams.set("u", provider.href);
    const rows = await getJson("download " + batch.join(", "), proxy || provider,
      proxy ? {headers:{"x-proxy-key":env.OM_PROXY_KEY ?? ""}} : {});
    if (!Array.isArray(rows) || rows.length !== spots.length) throw new Error("Italian provider response has the wrong number of spots");
    for (const model of batch) {
      feeds[model] = rows.map(({hourly}) => {
        if (!Array.isArray(hourly?.time) || !hourly.time.length) throw new Error("Missing Italian hourly axis");
        return {hourly:{time:hourly.time,...Object.fromEntries(fields.map(field =>
          [field,hourly[field + "_" + model] ?? Array(hourly.time.length).fill(null)]))}};
      });
    }
  }
  if (dryRun) {
    console.log(`Italy dry run: ${spots.length} spots, ${models.length} model feeds downloaded.`);
    return;
  }
  const result = await getJson("publish forecast", worker + "/api/forecast/it/ingest", {
    method:"POST",
    headers:{"content-type":"application/json",authorization:"Bearer " + env.FORECAST_INGEST_TOKEN},
    body:JSON.stringify({spot_ids:spots.map(spot=>spot.id),time:new Date().toISOString(),feeds}),
  });
  console.log(`Italy: ${result.stored ? "stored" : "already current"} · ${result.spots} spots · ${result.time}`);
}

sync().catch(error => {
  console.error("Italian forecast sync failed:", error.message);
  process.exitCode = 1;
});
