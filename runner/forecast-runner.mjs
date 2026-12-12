// Wind2Plane forecast runner (GitHub Actions or any machine with Node >= 18).

import { appendFileSync } from "node:fs";

const env = process.env;
const WORKER = (env.WORKER_URL ?? "").replace(/\/+$/, "");
const TOKEN = env.FORECAST_INGEST_TOKEN ?? "";
const BASE = (env.OPEN_METEO_BASE ?? "https://api.open-meteo.com").replace(/\/+$/, "");
const flag = name => /^(1|true)$/i.test(env[name] ?? "");
const DRY = flag("DRY_RUN"), FORCE = flag("FORCE_ALL");
const RETRY_DELAY_MS = Number(env.RETRY_DELAY_MS ?? 8000);

const FIELDS = ["wind_speed_10m", "wind_gusts_10m", "wind_direction_10m", "is_day"];
const DEFAULT_MODELS = ["knmi_harmonie_arome_netherlands", "meteofrance_arome_france_hd", "icon_d2", "icon_eu", "ecmwf_ifs", "gfs_global"];

const META_IDS = {
  icon_d2: "dwd_icon_d2",
  icon_eu: "dwd_icon_eu",
  gfs_global: "ncep_gfs013"
};

// UTC cycle spacing and estimated time before probing the exact-run archive.
const EXACT_RUN_CYCLES = {
  knmi_harmonie_arome_netherlands: [1, 2.5],
  meteofrance_arome_france_hd: [3, 5],
  icon_d2: [3, 2],
  icon_eu: [6, 4],
  ecmwf_ifs: [6, 6],
  gfs_global: [6, 4]
};

const AVAILABILITY_MARGIN_MS = 10 * 60000;

const lines = [];
const log = message => {
  console.log(message);
  lines.push(message);
};

const finish = code => {
  if (env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(
        env.GITHUB_STEP_SUMMARY,
        "### Wind2Plane forecast sync\n\n```\n" +
        lines.join("\n") +
        "\n```\n"
      );
    } catch {}
  }
  process.exit(code);
};

const fail = message => {
  console.error("::error::" + message);
  lines.push("ERROR " + message);
  finish(1);
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Send Open-Meteo calls through our own Cloudflare Worker (own quota instead of
// the shared GitHub runner IP) and log the quota left after each call.
const PROXY = env.OM_PROXY_URL ?? "";
const directFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (!url.hostname.endsWith("open-meteo.com")) return directFetch(input, init);
  let response;
  if (PROXY) {
    const headers = new Headers(init.headers);
    headers.set("x-proxy-key", env.OM_PROXY_KEY ?? "");
    response = await directFetch(PROXY + "?u=" + encodeURIComponent(url.href), { ...init, headers });
  } else {
    response = await directFetch(input, init);
  }
  const cost = response.headers.get("x-ratelimit-cost");
  const left = response.headers.get("x-ratelimit-remaining");
  if (cost || left) {
    log(`quota ${PROXY ? "relay" : "direct"}: cost ${cost ?? "?"} · left ${left ?? "?"} of ${response.headers.get("x-ratelimit-limit") ?? "?"}`);
  }
  return response;
};

if (!WORKER) fail("WORKER_URL is not set");
if (!DRY && TOKEN.length < 32)
  fail("FORECAST_INGEST_TOKEN is missing or shorter than 32 characters");

const auth = {
  authorization: "Bearer " + TOKEN,
  "x-forecast-transport": PROXY ? "relay" : "direct",
  "x-outlook-sync": "batch"
};

async function worker(path, init = {}) {
  const response = await fetch(WORKER + path, {
    ...init,
    headers: {
      ...auth,
      "content-type": "application/json",
      ...init.headers
    },
    signal: AbortSignal.timeout(30000)
  });

  const body = await response.json().catch(() => null);
  return { status: response.status, ok: response.ok, body };
}

async function completeOutlookBatch() {
  if (DRY) return;
  const response = await worker("/api/forecast/ingest", {
    method: "POST",
    body: JSON.stringify({ type: "heartbeat" })
  });
  if (!response.ok) fail("Worker could not acknowledge forecast batch: HTTP " + response.status);
}

// ---------------------------------------------------------------- state

let spots, models, runs = {}, blockedUntil = 0, batchBlockedUntil = 0, exactBlockedUntil = 0, shortAxes = [], repairModels = [], cooldowns;

if (DRY) {
  const catalogue = await (
    await fetch(WORKER + "/spots.json", {
      signal: AbortSignal.timeout(30000)
    })
  ).json().catch(() => null);

  if (!Array.isArray(catalogue?.spots))
    fail("Cannot read " + WORKER + "/spots.json");

  spots = catalogue.spots.map(spot => ({
    id: spot.id,
    lat: spot.location.lat,
    lon: spot.location.lon
  }));

  models = DEFAULT_MODELS;
  log("DRY RUN: nothing is written to the Worker");
} else {
  const state = await worker("/api/forecast/ingest");

  if (!state.ok)
    fail("Worker state request failed: HTTP " +
      state.status + " " + JSON.stringify(state.body));

  ({
    spots,
    models,
    runs,
    short_axes: shortAxes = [],
    repair_models: repairModels = [],
    blocked_until: blockedUntil,
    cooldowns
  } = state.body);
  batchBlockedUntil = cooldowns?.standard ?? blockedUntil;
  exactBlockedUntil = cooldowns?.single_runs ?? blockedUntil;
}

log(`Spots: ${spots.length} · models: ${models.length}`);

// The Single Runs pause saved on 12 Dec belongs to the old shared runner IP.
// Ignore it now that calls go through our relay; expires by itself.
if (PROXY && exactBlockedUntil <= Date.parse("2026-12-13T00:05:00Z")) exactBlockedUntil = 0;

const standardPaused = batchBlockedUntil > Date.now();
const exactPaused = exactBlockedUntil > Date.now();
for (const [channel, until] of [["Standard", batchBlockedUntil], ["Single Runs", exactBlockedUntil]]) {
  if (until > Date.now()) log(`${channel} API cooldown until ${new Date(until).toISOString()}`);
}
if (standardPaused && exactPaused) {
  log('Both Open-Meteo endpoints are in cooldown.');
  finish(0);
}

// ---------------------------------------------------------------- metadata

const now = Date.now();

function handleProviderOutage(message) {
  const missing = models.filter(id => !Number.isFinite(runs[id]));

  const delayed = models.filter(id => {
    const [cycleHours, lagHours] = EXACT_RUN_CYCLES[id];
    return now - runs[id] * 1000 >
      (lagHours + 2 * cycleHours) * 3600000;
  });

  const overdue = delayed.filter(id => {
    const [cycleHours, lagHours] = EXACT_RUN_CYCLES[id];
    return now - runs[id] * 1000 >
      (lagHours + 2 * cycleHours + 3) * 3600000;
  });

  if (DRY || missing.length || delayed.length >= 2 || overdue.length) {
    fail(message + " · missing or stale: " +
      [...missing, ...delayed].join(", "));
  }

  const detail = delayed.length
    ? " · delayed model: " + delayed.join(", ")
    : "";

  log("WARNING " + message + detail +
    " · serving cached runs; next timer will retry.");

  console.log("::warning::" + message + detail + "; serving cached runs");
  finish(0);
}

async function readRunMetadata(id) {
  const url = `${BASE}/data/${META_IDS[id] ?? id}/static/meta.json`;

  const request = () => fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(15000)
  });

  let response = await request().catch(error => {
    log(`${id}: metadata request failed (${error.message}); retrying once`);
    return null;
  });

  if (!response || response.status >= 500) {
    if (response) {
      log(`${id}: metadata HTTP ${response.status}; retrying once`);
      await response.body?.cancel();
    }

    await sleep(Math.min(RETRY_DELAY_MS, 4000));

    try {
      response = await request();
    } catch (error) {
      throw Object.assign(error, { transient: true });
    }
  }

  if (!response.ok)
    throw Object.assign(
      new Error("Metadata HTTP " + response.status),
      { transient: response.status >= 500 }
    );

  return response.json();
}

// The free API queues concurrent requests from the same IP.
const metadata = [];
for (const id of models) {
  try {
    metadata.push({ status: "fulfilled", value: await readRunMetadata(id) });
  } catch (reason) {
    metadata.push({ status: "rejected", reason });
  }
}
const due = [];
let gfsDue = false;

models.forEach((id, index) => {
  const meta = metadata[index];
  const run = meta.value?.last_run_initialisation_time;
  const available = meta.value?.last_run_availability_time;

  if (!Number.isFinite(run) || !Number.isFinite(available)) {
    log(`${id}: run metadata unavailable (${meta.reason?.message ?? "invalid"})`);
    return;
  }

  const stored = runs[id] ?? 0;

  const extendStoredRun = run === stored &&
    (repairModels.includes(id) ||
      (["ecmwf_ifs", "icon_eu"].includes(id) && shortAxes.includes(id)));

  const isDue = FORCE ||
    ((run > stored || extendStoredRun) &&
      available * 1000 + AVAILABILITY_MARGIN_MS <= now);

  log(`${id}: run ${new Date(run * 1000).toISOString()} · stored ${stored ? new Date(stored * 1000).toISOString() : "none"} · ${isDue ? "DUE" : run > stored ? "waiting for availability margin" : "up to date"}`);

  if (id === "gfs_global") gfsDue = isDue;
  else if (isDue) due.push({ id, run });
});

// NOAA GFS 0.25° gust records, GRIB2 template 5.3, no bitmap or missing values.
function decodeGustGrid(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (view.getUint32(0) !== 0x47524942 || bytes[7] !== 2 || view.getBigUint64(8) !== BigInt(bytes.length)) {
    throw new Error('Invalid GRIB2 record');
  }
  const section = {};
  for (let offset = 16; offset < bytes.length - 4;) {
    const size = view.getUint32(offset);
    if (size < 5 || size > bytes.length - 4 - offset) throw new Error('Invalid GRIB2 section');
    section[bytes[offset + 4]] = offset;
    offset += size;
  }
  const grid = section[3], product = section[4], packing = section[5];
  const count = view.getUint32(packing + 5);
  if (!grid || !product || !packing || !section[6] || !section[7] ||
      view.getUint16(grid + 12) !== 0 || view.getUint32(grid + 30) !== 1440 ||
      view.getUint32(grid + 34) !== 721 || bytes[grid + 71] !== 0 ||
      count !== 1440 * 721 || bytes[product + 9] !== 2 || bytes[product + 10] !== 22 ||
      view.getUint16(packing + 9) !== 3 || bytes[section[6] + 5] !== 255 ||
      bytes[packing + 22] !== 0 || bytes[packing + 47] !== 2) {
    throw new Error('Unsupported NOAA gust grid or packing');
  }
  const groupCount = view.getUint32(packing + 31);
  if (!groupCount || groupCount > count) throw new Error('Invalid NOAA group count');
  const reference = view.getFloat32(packing + 11);
  const signed16 = offset => {
    const n = view.getUint16(offset);
    return n & 0x8000 ? -(n & 0x7fff) : n;
  };
  const binary = 2 ** signed16(packing + 15);
  const decimal = 10 ** -signed16(packing + 17);
  const extraBytes = bytes[packing + 48];
  let bit = (section[7] + 5) * 8;
  function read(width) {
    if (width > 32 || bit + width > (bytes.length - 4) * 8) throw new Error('Invalid NOAA bit field');
    let result = 0;
    while (width) {
      const shift = bit % 8, take = Math.min(width, 8 - shift);
      result = result * 2 ** take + ((bytes[bit >> 3] >> (8 - shift - take)) & ((1 << take) - 1));
      bit += take;
      width -= take;
    }
    return result;
  }
  const first = read(extraBytes * 8), second = read(extraBytes * 8);
  const minimumRaw = read(extraBytes * 8), sign = 2 ** (extraBytes * 8 - 1);
  const minimum = minimumRaw >= sign ? sign - minimumRaw : minimumRaw;
  const align = () => { bit = Math.ceil(bit / 8) * 8; };
  const refs = Array.from({length: groupCount}, () => read(bytes[packing + 19]));
  align();
  const widths = Array.from({length: groupCount}, () => bytes[packing + 35] + read(bytes[packing + 36]));
  align();
  const lengths = Array.from({length: groupCount}, () =>
    view.getUint32(packing + 37) + bytes[packing + 41] * read(bytes[packing + 46]));
  lengths[groupCount - 1] = view.getUint32(packing + 42);
  align();
  const values = new Float32Array(count);
  let index = 0, prev = first, prior = first;
  for (let group = 0; group < groupCount; group++) {
    for (let position = 0; position < lengths[group]; position++) {
      if (index >= count) throw new Error('NOAA grid has too many values');
      const delta = refs[group] + read(widths[group]) + minimum;
      const value = index === 0 ? first : index === 1 ? second : delta + 2 * prev - prior;
      values[index++] = (reference + binary * value) * decimal;
      prior = prev;
      prev = value;
    }
  }
  if (index !== count) throw new Error('Incomplete NOAA grid');
  return (lat, lon) => {
    const row = Math.round((90 - lat) * 4);
    const column = (Math.round(lon * 4) % 1440 + 1440) % 1440;
    return values[row * 1440 + column] * 1.943844492;
  };
}

async function syncGfs(run) {
  const shape = new URLSearchParams({
    latitude: spots.map(spot => spot.lat).join(","),
    longitude: spots.map(spot => spot.lon).join(","),
    hourly: FIELDS.join(","), timezone: "GMT", forecast_days: "16", wind_speed_unit: "kn",
    run: new Date(run * 1000).toISOString().slice(0, 16)
  });
  async function exact(models, fields, probe = false) {
    const query = new URLSearchParams(shape);
    query.set("models", models);
    query.set("hourly", fields.join(","));
    if (probe) {
      query.set("latitude", spots[0].lat);
      query.set("longitude", spots[0].lon);
      query.set("forecast_days", "1");
    }
    log(`gfs_global: ${models} ${probe ? "readiness probe" : "full download"} · ${fields.join(",")}`);
    const response = await fetch("https://single-runs-api.open-meteo.com/v1/forecast?" + query, {
      signal: AbortSignal.timeout(25000)
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const reason = typeof payload?.reason === "string" ? payload.reason.replace(/\s+/g, " ").trim().slice(0, 240) : "";
      if (response.status === 429) {
        exactLimited = true;
        const header = response.headers.get("retry-after");
        exactReason = reason || exactReason;
        log(`${models} Single Runs 429 · Retry-After ${header ?? "missing"} · ${String(exactReason).slice(0, 180)}`);
        const reset = new Date(); reset.setUTCHours(24, 1, 0, 0);
        const seconds = /^\d+$/.test(header ?? "") ? Number(header) : header ? Math.ceil((Date.parse(header) - Date.now()) / 1000) : NaN;
        exactRetrySeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : /daily/i.test(exactReason) ? Math.ceil((reset.getTime() - Date.now()) / 1000) : /hourly/i.test(exactReason) ? 3660 : /concurrent|minut/i.test(exactReason) ? 120 : 1800;
      }
      throw new Error(`${models} ${probe ? "probe" : "download"} HTTP ${response.status} · ${reason || "provider reason unavailable"}`);
    }
    const rows = await response.json();
    if (probe) {
      const hourly = (Array.isArray(rows) ? rows[0] : rows)?.hourly;
      if (!fields.every(field => hourly?.[field]?.some(Number.isFinite))) {
        throw new Error(models + " exact run has no data yet");
      }
      return;
    }
    if (!Array.isArray(rows) || rows.length !== spots.length) throw new Error("GFS catalogue mismatch");
    return rows;
  }

  // Probe the gust grid first, since it can lag behind the 0.13° grid.
  await exact("ncep_gfs025", ["wind_gusts_10m"], true);
  const alternate = await exact("ncep_gfs025", ["wind_gusts_10m"]);
  const wind = await exact("ncep_gfs013", ["wind_speed_10m", "wind_direction_10m", "is_day"]);
  const utc = new Date(run * 1000).toISOString();
  const cycle = utc.slice(11, 13);
  const root = `https://noaa-gfs-bdp-pds.s3.amazonaws.com/gfs.${utc.slice(0, 10).replaceAll("-", "")}/${cycle}/atmos/gfs.t${cycle}z.pgrb2.0p25.f`;
  const times = wind[0].hourly.time;
  if (!wind.every(({hourly}, i) => hourly.time.length === times.length &&
    hourly.time.every((time, j) => time === times[j]) &&
    ["wind_speed_10m", "wind_direction_10m", "is_day"].every(field => hourly[field]?.length === times.length) &&
    alternate[i].hourly.wind_gusts_10m?.length === alternate[i].hourly.time.length)) {
    throw new Error("Incomplete or unaligned GFS fields");
  }
  const native = new Map();
  const nativeTimes = times.map(time => ({time, lead:(Date.parse(time + "Z") / 1000 - run) / 3600}))
    .filter(({lead}) => Number.isInteger(lead) && lead >= 0 && lead <= 384 && (lead <= 120 || lead % 3 === 0));
  const deadline = AbortSignal.timeout(95000);
  let cursor = 0;
  await Promise.all(Array.from({length:16}, async () => {
    while (!deadline.aborted && cursor < nativeTimes.length) {
      const {lead,time} = nativeTimes[cursor++];
      try {
        const url = root + String(lead).padStart(3, "0");
        const signal = AbortSignal.any([deadline, AbortSignal.timeout(7000)]);
        const index = await fetch(url + ".idx", {signal});
        if (!index.ok) continue;
        const lines = (await index.text()).trim().split("\n");
        const record = lines.findIndex(line => line.includes(":GUST:surface:"));
        if (record < 0 || !lines[record + 1]) continue;
        const start = Number(lines[record].split(":")[1]);
        const end = Number(lines[record + 1].split(":")[1]) - 1;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end - start > 2500000) continue;
        const response = await fetch(url, {headers:{Range:`bytes=${start}-${end}`},signal});
        if (response.status !== 206) continue;
        const grid = decodeGustGrid(await response.arrayBuffer());
        native.set(time, spots.map(({lat,lon}) => Number(grid(lat,lon).toFixed(2))));
      } catch {
        // The aligned Open-Meteo sample remains available if a NOAA record fails.
      }
    }
  }));
  const localClock = new Intl.DateTimeFormat("sv-SE", {
    timeZone:"Europe/Amsterdam", year:"numeric", month:"2-digit", day:"2-digit",
    hour:"2-digit", minute:"2-digit", hourCycle:"h23"
  });
  let anomalies = 0, noaa = 0, fallback = 0;
  const forecast = wind.map((row, i) => {
    const {hourly} = row;
    const other = alternate[i].hourly;
    const gustByTime = new Map(other.time.map((time,j) => [time,other.wind_gusts_10m[j]]));
    const gust_source = [];
    const wind_gusts_10m = times.map((time,j) => {
      const mean = hourly.wind_speed_10m[j];
      const primary = native.get(time)?.[i];
      const backup = gustByTime.get(time);
      if (Number.isFinite(primary) && primary >= mean) { noaa++; gust_source.push(1); return primary; }
      if (Number.isFinite(backup) && backup >= mean) { fallback++; gust_source.push(2); return backup; }
      const gust = Number.isFinite(primary) ? primary : backup;
      if (Number.isFinite(gust) && Number.isFinite(mean) && gust < mean) anomalies++;
      gust_source.push(Number.isFinite(primary) ? 1 : Number.isFinite(backup) ? 2 : 0);
      return Number.isFinite(gust) ? gust : null;
    });
    const covered = times.filter((_,j) => [hourly.wind_speed_10m[j],hourly.wind_direction_10m[j],wind_gusts_10m[j]].every(Number.isFinite));
    const span = Date.parse(covered.at(-1) + "Z") - Date.parse(covered[0] + "Z");
    if (covered.length < 330 || span < 14 * 86400000) throw new Error("Insufficient GFS coverage for " + spots[i].id);
    return {...row, gfs_sources_version:1, gust_source, hourly:{...hourly,wind_gusts_10m,
      time:times.map(time => localClock.format(new Date(time + "Z")).replace(" ","T"))
    }};
  });
  log(`gfs_global: ${forecast.length} spots · NOAA ${noaa} · Open-Meteo ${fallback} · anomalous ${anomalies}`);
  if (DRY) return 0;
  const result = await worker("/api/forecast/ingest", {method:"POST",body:JSON.stringify({
    type:"model",id:"gfs_global",run,spot_ids:spots.map(spot=>spot.id),forecast
  })});
  if (!result.ok) throw new Error("Worker ingest HTTP " + result.status + " " + JSON.stringify(result.body));
  log("gfs_global: " + (result.body.stored ? "stored" : result.body.reason));
  return Number(result.body.stored);
}


// GFS uses exact-run requests in both the normal and recovery paths.
const gfsMeta = metadata[models.indexOf("gfs_global")]?.value;
const gfsStored = runs.gfs_global ?? 0;
const gfsRun = gfsDue ? Math.max(gfsStored, gfsMeta.last_run_initialisation_time) : gfsStored;
let gfsSaved = 0;
let exactLimited = false;
let exactRetrySeconds = 1800;
let exactReason = "Single Runs API rate limit";
if (!exactPaused && gfsRun && (FORCE || gfsRun > gfsStored || repairModels.includes("gfs_global"))) {
  // If the newest cycle is not complete yet, fall back to the previous ones
  // instead of staying on an old stored run.
  const newer = [gfsRun, gfsRun - 21600, gfsRun - 43200].filter(run => run > gfsStored);
  for (const candidate of new Set([...newer, gfsStored])) {
    if (!candidate || (candidate === gfsStored && !FORCE && !repairModels.includes("gfs_global"))) continue;
    try {
      gfsSaved = await syncGfs(candidate);
      break;
    } catch (error) {
      log("WARNING gfs_global: " + error.message);
      if (exactLimited) break;
    }
  }
}

if (exactLimited && !DRY) {
  const result = await worker("/api/forecast/ingest", {
    method: "POST",
    body: JSON.stringify({
      type: "rate_limit",
      channel: "single_runs",
      retry_after_seconds: exactRetrySeconds,
      reason: exactReason
    })
  });
  if (!result.ok) fail("Worker could not persist GFS cooldown");
  log("Single Runs cooldown saved after GFS 429");
}

// ---------------------------------------------------------------- exact runs

async function syncExactRuns(upToDate = new Set()) {
  if (DRY || env.OPEN_METEO_BASE || exactPaused) return 0;
  if (exactLimited) return 0;

  const hourMs = 3600000;
  let saved = 0;

  const orderedModels = [...models].sort(
    (a, b) => Number(b === "gfs_global") - Number(a === "gfs_global")
  );

  for (const id of orderedModels) {
    const cycle = EXACT_RUN_CYCLES[id];
    if (id === "gfs_global" || !cycle || upToDate.has(id)) continue;

    const [interval, lag] = cycle;

    const expected = Math.floor(
      (now - lag * hourMs) / (interval * hourMs)
    ) * interval * 3600;

    const latest = metadata[models.indexOf(id)]?.value?.last_run_initialisation_time ?? 0;

    const stored = runs[id] ?? 0;
    const backfill = repairModels.includes(id) ||
      (["ecmwf_ifs", "icon_eu"].includes(id) && shortAxes.includes(id));

    const targetRuns = [...new Set([
      ...(latest > 0 ? [latest] : []),
      ...(backfill && stored > 0 ? [stored] : [])
    ])];

    for (const run of targetRuns) {
      if (run < stored || (run === stored && !backfill)) continue;
      const available = metadata[models.indexOf(id)]?.value?.last_run_availability_time;
      if (run > stored && (!Number.isFinite(available) || available * 1000 + AVAILABILITY_MARGIN_MS > now)) continue;

      const runTime = new Date(run * 1000).toISOString().slice(0, 16);

      const query = new URLSearchParams({
        latitude: spots.map(spot => spot.lat).join(","),
        longitude: spots.map(spot => spot.lon).join(","),
        hourly: FIELDS.join(","),
        models: id,
        run: runTime,
        wind_speed_unit: "kn",
        timezone: "Europe/Amsterdam",
        forecast_days: "16"
      });

      try {
        const response = await fetch(
          "https://single-runs-api.open-meteo.com/v1/forecast?" + query,
          { signal: AbortSignal.timeout(30000) }
        );

        if (response.status === 429) {
          const retryAfter = response.headers.get("retry-after");

          const seconds = /^\d+$/.test(retryAfter ?? "")
            ? Number(retryAfter)
            : retryAfter
              ? Math.max(0, Math.ceil(
                  (Date.parse(retryAfter) - Date.now()) / 1000
                ))
              : NaN;

          const reason = (await response.json().catch(() => null))?.reason
            ?? "Single Runs API rate limit";

          const reset = new Date();
          reset.setUTCHours(24, 1, 0, 0);

          const fallback = /daily/i.test(reason)
            ? Math.ceil((reset.getTime() - Date.now()) / 1000)
            : /hourly/i.test(reason) ? 3660 : /concurrent|minut/i.test(reason) ? 120 : 1800;

          const result = await worker("/api/forecast/ingest", {
            method: "POST",
            body: JSON.stringify({
              type: "rate_limit",
              channel: "single_runs",
              retry_after_seconds: Number.isFinite(seconds)
                ? seconds : fallback,
              reason
            })
          });

          if (!result.ok)
            fail("Worker could not persist the exact-run cooldown");

          log(`${id} Single Runs 429 · Retry-After ${retryAfter ?? "missing"} · ${String(reason).slice(0, 180)} · cooldown saved`);
          return saved;
        }

        if (!response.ok) {
          log(id + ": exact run " + runTime +
            "Z unavailable (HTTP " + response.status + ")");

          if (response.status === 400 || response.status === 404) continue;
          break;
        }

        const forecast = await response.json();

        if (
          !Array.isArray(forecast) ||
          forecast.length !== spots.length ||
          !forecast.every(({ hourly }) =>
            Array.isArray(hourly?.time) &&
            hourly.time.length >= 24 &&
            FIELDS.every(field =>
              hourly[field]?.length === hourly.time.length
            ) &&
            ["wind_speed_10m", "wind_gusts_10m", "wind_direction_10m"]
              .every(field => hourly[field].some(Number.isFinite))
          )
        ) {
          log(id + ": exact run has incomplete forecast data");
          continue;
        }

        const result = await worker("/api/forecast/ingest", {
          method: "POST",
          body: JSON.stringify({
            type: "model",
            id,
            run,
            spot_ids: spots.map(spot => spot.id),
            forecast
          })
        });

        if (!result.ok)
          fail(id + ": Worker rejected exact run, HTTP " + result.status);

        if (result.body.stored) saved++;

        log(id + ": exact run " + runTime + "Z " +
          (result.ok
            ? result.body.stored ? "stored" : result.body.reason
            : "rejected, HTTP " + result.status));

        if (result.ok) break;

      } catch (error) {
        log(id + ": exact run check failed: " + error.message);
        break;
      }
    }
  }

  return saved;
}

if (standardPaused || !due.length) {
  if (standardPaused) log('Standard API cooldown active; checking Single Runs independently.');
  const saved = gfsSaved + await syncExactRuns();

  if (!saved && metadata.every(result => result.status === "rejected")) {
    if (metadata.every(result => result.reason?.transient))
      handleProviderOutage(
        "Open-Meteo run metadata temporarily unavailable for every model"
      );

    fail("Open-Meteo run metadata unavailable for every model");
  }

  await completeOutlookBatch();

  log(saved
    ? `Stored ${saved} exact model run(s).`
    : "No new model run among reachable metadata.");

  finish(0);
}

// ---------------------------------------------------------------- batch

const params = new URLSearchParams({
  latitude: spots.map(spot => spot.lat).join(","),
  longitude: spots.map(spot => spot.lon).join(","),
  hourly: FIELDS.join(","),
  models: due.map(model => model.id).join(","),
  wind_speed_unit: "kn",
  timezone: "Europe/Amsterdam",
  forecast_days: "16"
});

let response;

for (let attempt = 1; ; attempt++) {
  try {
    response = await fetch(`${BASE}/v1/forecast?${params}`, {
      signal: AbortSignal.timeout(60000)
    });

    if (response.status < 500 || attempt === 2) break;

    log(`Open-Meteo HTTP ${response.status}, retrying once`);

  } catch (error) {
    if (attempt === 2) {
      log("Open-Meteo connection failed: " + error.message);
      break;
    }

    log("Open-Meteo connection failed, retrying once");
  }

  await sleep(RETRY_DELAY_MS);
}

if (!response || response.status >= 500) {
  log(`Open-Meteo batch unavailable (${response?.status ?? "network error"}); trying exact model runs.`);

  const recovered = await syncExactRuns();
  await completeOutlookBatch();

  if (!recovered)
    handleProviderOutage(
      "Forecast batch unavailable and no exact run could be stored"
    );

  log(`Stored ${recovered} exact model run(s).`);
  finish(0);
}

const quota = Object.fromEntries(
  ["cost", "limit", "remaining", "window", "reset"].map(name => [
    name,
    response.headers.get("x-ratelimit-" + name)
  ])
);

log(`Open-Meteo HTTP ${response.status} · ${due.length} models · ${spots.length} spots · quota ${JSON.stringify(quota)}`);

if (response.status === 429) {
  const error = await response.json().catch(() => null);
  const reason = typeof error?.reason === "string" ? error.reason : "";
  const header = response.headers.get("retry-after");

  let seconds = header && /^\d+$/.test(header)
    ? Number(header)
    : header
      ? Math.ceil((Date.parse(header) - Date.now()) / 1000)
      : NaN;

  if (!Number.isFinite(seconds) || seconds < 0) {
    const date = new Date();

    seconds = /daily/i.test(reason)
      ? Math.ceil((
          Date.UTC(
            date.getUTCFullYear(),
            date.getUTCMonth(),
            date.getUTCDate() + 1,
            0, 1
          ) - date.getTime()
        ) / 1000)
      : /hourly/i.test(reason) ? 3660
      : /concurrent|minut/i.test(reason) ? 120
      : 1800;
  }

  log(`429 from Open-Meteo: ${reason || "no reason given"} · waiting ${Math.round(seconds / 60)} min`);

  console.log(`::warning::Open-Meteo 429 (${reason}); cooldown ${Math.round(seconds / 60)} min`);

  if (!DRY) {
    const result = await worker("/api/forecast/ingest", {
      method: "POST",
      body: JSON.stringify({
        type: "rate_limit",
        channel: "standard",
        retry_after_seconds: seconds,
        reason
      })
    });
    if (!result.ok) fail("Worker could not persist Standard API cooldown");
  }

  await syncExactRuns();
  await completeOutlookBatch();
  finish(0);
}

if (!response.ok)
  fail("Open-Meteo HTTP " + response.status);

const payload = await response.json();
const locations = Array.isArray(payload) ? payload : [payload];

if (locations.length !== spots.length)
  fail(`Incomplete location forecast: ${locations.length}/${spots.length}`);

// ---------------------------------------------------------------- split and push

let failures = 0, stored = gfsSaved;
const handled = new Set();

for (const model of due) {
  const suffix = due.length > 1
    ? "_" + (model.id)
    : "";

  const forecast = locations.map(
    ({ hourly, hourly_units, ...location }) => ({
      ...location,
      hourly: {
        time: hourly?.time,
        ...Object.fromEntries(
          FIELDS.map(field => [field, hourly?.[field + suffix]])
        )
      },
      hourly_units: {
        time: hourly_units?.time,
        ...Object.fromEntries(
          FIELDS.map(field => [field, hourly_units?.[field + suffix]])
        )
      }
    })
  );

  if (!forecast.every(({ hourly }) =>
    Array.isArray(hourly.time) &&
    hourly.time.length > 0 &&
    FIELDS.every(field =>
      hourly[field]?.length === hourly.time.length
    )
  )) {
    log(`${model.id}: incomplete model forecast, skipped`);
    failures++;
    continue;
  }

  if (DRY) {
    log(`${model.id}: ${forecast.length} locations, ${forecast[0].hourly.time.length} hours (dry run, not sent)`);
    continue;
  }

  const result = await worker("/api/forecast/ingest", {
    method: "POST",
    body: JSON.stringify({
      type: "model",
      id: model.id,
      run: model.run,
      spot_ids: spots.map(spot => spot.id),
      forecast
    })
  });

  if (!result.ok) {
    log(`${model.id}: Worker rejected the data, HTTP ${result.status} ${JSON.stringify(result.body)}`);
    failures++;
    continue;
  }

  log(`${model.id}: ${result.body.stored ? "stored" : "not stored (" + result.body.reason + ")"}`);

  handled.add(model.id);

  if (result.body.stored) stored++;
}

stored += await syncExactRuns(handled);
await completeOutlookBatch();

log(DRY
  ? "Dry run complete."
  : `Done: ${stored} stored, ${failures} failed.`);

finish(failures ? 1 : 0);
