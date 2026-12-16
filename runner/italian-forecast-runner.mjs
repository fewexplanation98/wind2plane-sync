const env = process.env;
const worker = (env.WORKER_URL ?? "").replace(/\/+$/, "");
const dryRun = /^(1|true)$/i.test(env.DRY_RUN ?? "");
const fields = ["wind_speed_10m", "wind_gusts_10m", "wind_direction_10m"];
const models = ["icon_eu", "ecmwf_ifs", "gfs_global", "meteofrance_arpege_europe", "meteofrance_arome_france_hd", "icon_d2"];

async function getJson(url, options = {}) {
  const response = await fetch(url, {...options, signal:AbortSignal.timeout(25000)});
  if (!response.ok) throw new Error(`${options.method ?? "GET"} ${new URL(url).pathname}: HTTP ${response.status}`);
  return response.json();
}

async function sync() {
  if (!worker) throw new Error("WORKER_URL is missing");
  if (!dryRun && (env.FORECAST_INGEST_TOKEN ?? "").length < 32) throw new Error("Italy ingest token is missing");
  if (!dryRun) {
    const current = await getJson(worker + "/api/forecast/it", {cache:"no-store"});
    if (!current.stale && Date.now() - Date.parse(current.time) < 90 * 60000) {
      console.log("Italian forecast is current. No provider request needed.");
      return;
    }
  }

  const catalogue = await getJson(worker + "/spots-it.json");
  const spots = catalogue.spots.filter(spot => spot.forecast_ready);
  const params = new URLSearchParams({
    latitude: spots.map(spot => spot.location.lat).join(","),
    longitude: spots.map(spot => spot.location.lon).join(","),
    models: models.join(","), hourly: fields.join(","), wind_speed_unit:"kn",
    timezone:"Europe/Rome", forecast_days:"7",
  });
  const provider = new URL("/v1/forecast?" + params, env.OPEN_METEO_BASE || "https://api.open-meteo.com");
  const proxy = env.OM_PROXY_URL && new URL(env.OM_PROXY_URL);
  if (proxy) proxy.searchParams.set("u", provider.href);
  const rows = await getJson(proxy || provider, proxy ? {headers:{"x-proxy-key":env.OM_PROXY_KEY ?? ""}} : {});
  if (!Array.isArray(rows) || rows.length !== spots.length) throw new Error("Italian provider response has the wrong number of spots");
  const feeds = Object.fromEntries(models.map(model => [model, rows.map(({hourly}) => {
    if (!Array.isArray(hourly?.time) || !hourly.time.length) throw new Error("Missing Italian hourly axis");
    return {hourly:{time:hourly.time,...Object.fromEntries(fields.map(field =>
      [field,hourly[field + "_" + model] ?? Array(hourly.time.length).fill(null)]))}};
  })]));
  if (dryRun) {
    console.log(`Italy dry run: ${spots.length} spots, ${models.length} model feeds downloaded.`);
    return;
  }
  const result = await getJson(worker + "/api/forecast/it/ingest", {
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
