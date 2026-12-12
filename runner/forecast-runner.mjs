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
  gfs_global: "ncep_gfs025"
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

if (!WORKER) fail("WORKER_URL is not set");
if (!DRY && TOKEN.length < 32)
  fail("FORECAST_INGEST_TOKEN is missing or shorter than 32 characters");

const auth = { authorization: "Bearer " + TOKEN };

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

const standardPaused = batchBlockedUntil > Date.now();
const exactPaused = exactBlockedUntil > Date.now();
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

const metadata = await Promise.allSettled(models.map(readRunMetadata));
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

async function syncGfs(run) {
  const query = new URLSearchParams({
    latitude: spots.map(spot => spot.lat).join(","),
    longitude: spots.map(spot => spot.lon).join(","),
    hourly: FIELDS.join(","),
    models: META_IDS.gfs_global,
    timezone: "Europe/Amsterdam",
    forecast_days: "16",
    wind_speed_unit: "kn",
    run: new Date(run * 1000).toISOString().slice(0, 16)
  });
  const response = await fetch("https://single-runs-api.open-meteo.com/v1/forecast?" + query, {
    signal: AbortSignal.timeout(60000)
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const reason = typeof payload?.reason === "string" ? payload.reason.slice(0, 240) : "";
    if (response.status === 429) {
      exactLimited = true;
      exactReason = reason || exactReason;
      const header = response.headers.get("retry-after");
      const seconds = /^\d+$/.test(header ?? "") ? Number(header)
        : header ? Math.ceil((Date.parse(header) - Date.now()) / 1000) : NaN;
      const reset = new Date();
      reset.setUTCHours(24, 1, 0, 0);
      exactRetrySeconds = Number.isFinite(seconds) && seconds >= 0 ? seconds
        : /daily/i.test(exactReason) ? Math.ceil((reset.getTime() - Date.now()) / 1000)
        : /hourly/i.test(exactReason) ? 3660 : 1800;
    }
    throw new Error(`GFS 0.25° download HTTP ${response.status} · ${reason || "provider reason unavailable"}`);
  }

  const payload = await response.json();
  const rows = Array.isArray(payload) ? payload : [payload];
  if (rows.length !== spots.length) throw new Error("GFS catalogue mismatch");
  const forecast = rows.map((row, i) => {
    const {hourly} = row;
    const times = hourly?.time;
    if (!Array.isArray(times) || !FIELDS.every(field => hourly[field]?.length === times.length)) {
      throw new Error("Incomplete GFS fields for " + spots[i].id);
    }
    const covered = times.filter((_, j) => FIELDS.every(field => Number.isFinite(hourly[field][j])));
    const span = Date.parse(covered.at(-1) + "Z") - Date.parse(covered[0] + "Z");
    if (covered.length < 330 || span < 14 * 86400000) {
      throw new Error("Insufficient GFS coverage for " + spots[i].id);
    }
    return {
      ...row,
      gfs_sources_version: 1,
      gust_source: hourly.wind_gusts_10m.map(gust => Number.isFinite(gust) ? 2 : 0)
    };
  });

  log(`gfs_global: 0.25° · ${forecast.length} spots · ${forecast[0].hourly.time.length} hours`);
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
  for (const candidate of new Set([gfsRun, gfsStored])) {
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

  let saved = 0;

  for (const id of models) {
    if (id === "gfs_global" || upToDate.has(id)) continue;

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
            : /hourly/i.test(reason) ? 3660 : 1800;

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

  if (!DRY)
    await worker("/api/forecast/ingest", {
      method: "POST",
      body: JSON.stringify({ type: "heartbeat" })
    });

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
      : /minut/i.test(reason) ? 120
      : 1800;
  }

  log(`429 from Open-Meteo: ${reason || "no reason given"} · waiting ${Math.round(seconds / 60)} min`);

  console.log(`::warning::Open-Meteo 429 (${reason}); cooldown ${Math.round(seconds / 60)} min`);

  if (!DRY)
    await worker("/api/forecast/ingest", {
      method: "POST",
      body: JSON.stringify({
        type: "rate_limit",
        channel: "standard",
        retry_after_seconds: seconds,
        reason
      })
    });

  await syncExactRuns();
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

log(DRY
  ? "Dry run complete."
  : `Done: ${stored} stored, ${failures} failed.`);

finish(failures ? 1 : 0);
