#!/usr/bin/env python3
"""Refresh the NL wind map from exact Open-Meteo run archives (no point API quota)."""
import argparse
import base64
import os
import subprocess
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import fcntl
import gzip
import json
from pathlib import Path
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
import xml.etree.ElementTree as ET

import numpy as np
from omfiles import OmFileReader
from scipy.interpolate import RegularGridInterpolator
from scipy.spatial import Delaunay

BASE = "https://openmeteo.s3.amazonaws.com/"
BBOX = [2, 50.8, 8, 54.2]
NX, NY = 61, 56
U, V, G = "wind_u_component_10m", "wind_v_component_10m", "wind_gusts_10m"
SPEED, DIRECTION = "wind_speed_10m", "wind_direction_10m"
# Grid definitions from the corresponding Open-Meteo Swift domains.
# Entries with no regular grid have provider-native coordinates.
MODELS = {
    "knmi_harmonie_arome_netherlands": ("knmi_harmonie_arome_netherlands", (390, 390, 0, 49, .029, .018)),
    "meteofrance_arome_france_hd": ("meteofrance_arome_france_hd", (2801, 1791, -12, 37.5, .01, .01)),
    "icon_d2": ("dwd_icon_d2_native", None),
    "icon_eu": ("dwd_icon_eu_native", None),
    "ecmwf_ifs": ("ecmwf_ifs", None),
    "gfs_global": ("ncep_gfs013", (3072, 1536, -180, -.11714935 * 1535 / 2, 360 / 3072, .11714935)),
}
ITALY_MODEL_IDS = {"meteofrance_arome_france_hd","meteofrance_arpege_europe","icon_d2","icon_eu","ecmwf_ifs","gfs_global"}
MODELS["meteofrance_arpege_europe"] = ("meteofrance_arpege_europe", (741, 521, -32, 20, .1, .1))
GFS_GUST_GRID = (1440, 721, -180, -90, .25, .25)


EXTENDED_HORIZONS = {"icon_eu": 120, "ecmwf_ifs": 144, "gfs_global": 384}
UPDATED_GRID_MODELS = {*EXTENDED_HORIZONS, "knmi_harmonie_arome_netherlands"}


def forecast_horizon(model, run):
    if model == "ecmwf_ifs" and run.hour in (0, 12):
        return 240
    return EXTENDED_HORIZONS[model]


def forecast_times(model, wind_times, gust_times, run, first):
    available = [t for t in map(iso, wind_times) if t in gust_times and t > run and t >= first]
    if model not in EXTENDED_HORIZONS:
        return [t for t in available if t <= first + timedelta(hours=120)]

    last = run + timedelta(hours=forecast_horizon(model, run))
    available = [t for t in available if t <= last]
    selected = []
    for t in available:
        lead = (t - first).total_seconds() / 3600
        # Keep detail for the next day, and retain progressively wider spacing
        # further out so full-area grids fit the ingest request budget.
        hour = (t - run).total_seconds() / 3600
        if lead < 24 or hour % (3 if lead < 72 else 6 if lead < 168 else 12) == 0:
            selected.append(t)
    if available and available[-1] not in selected:
        selected.append(available[-1])
    return selected


def iso(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def request(path, method="GET", headers=None, limit=60_000_000):
    url = path if path.startswith(BASE) else BASE + path
    for attempt in range(3):
        try:
            with urlopen(Request(url, method=method, headers=headers or {}), timeout=18) as response:
                body = response.read(limit + 1)
                if len(body) > limit:
                    raise ValueError(f"Transfer limit exceeded for {url}")
                return response.status, response.headers, body
        except (URLError, TimeoutError) as error:
            if attempt == 2 or isinstance(error, HTTPError) and error.code in (403, 404):
                raise
            time.sleep(attempt + 1)


def metadata(path):
    return json.loads(request(path + "meta.json")[2])


class RangeFile:
    """Bounded range reads, shared across variable slices for one archive object."""
    block = 262_144

    def __init__(self, path, byte_budget=40_000_000):
        self.length = int(request(path, "HEAD")[1]["Content-Length"])
        self.blocks = []
        self.bytes = 0
        self.byte_budget = byte_budget

    def size(self, _path):
        return self.length

    def cat_file(self, path, start=None, end=None, **_kwargs):
        start = 0 if start is None else start
        end = self.length if end is None else end
        if start == end:
            return b""
        for left, right, data in reversed(self.blocks):
            if left <= start and end <= right:
                return data[start-left:end-left]
        left = start // self.block * self.block
        right = min(self.length, (end + self.block - 1) // self.block * self.block)
        if self.bytes + right - left > self.byte_budget:
            raise ValueError(f"Per-variable transfer limit reached for {path} ({self.byte_budget} bytes)")
        expected_range = f"bytes {left}-{right-1}/{self.length}"
        for attempt in range(3):
            status, headers, data = request(path, headers={"Range": f"bytes={left}-{right-1}"}, limit=right-left)
            if status == 206 and headers.get("Content-Range") == expected_range and len(data) == right-left:
                break
            if attempt == 2:
                raise ValueError(f"Incomplete range for {path}")
            time.sleep(attempt + 1)
        self.blocks.append((left, right, data))
        self.bytes += len(data)
        return data[start-left:end-left]


def archive_runs(dataset, now):
    for day in (now, now - timedelta(days=1)):
        prefix = f"data_run/{dataset}/{day:%Y/%m/%d}/"
        query = urlencode({"list-type": 2, "prefix": prefix, "delimiter": "/"})
        response = ET.fromstring(request("?" + query)[2])
        yield from sorted((e.text for e in response.findall(".//{*}CommonPrefixes/{*}Prefix")), reverse=True)


def display_points(bbox, nx, ny):
    west, south, east, north = bbox
    x, y = np.meshgrid(np.linspace(west, east, nx), np.linspace(south, north, ny))
    return x.ravel(), y.ravel()


def native_geometry(dataset, cache, bbox, nx, ny):
    west, south, east, north = bbox
    if dataset == "ecmwf_ifs":
        # O1280 follows the OM Gaussian grid's north-to-south indexing.
        lines = 1280
        row = np.arange(2*lines)
        widths = 20 + 4*np.minimum(row,2*lines-row-1)
        offsets = np.r_[0,np.cumsum(widths)]
        spacing = 180/(2*lines+.5)
        latitudes = (lines-row-.5)*spacing
        selected = row[(latitudes >= south-.2) & (latitudes <= north+.2)]
        ids, lat, lon = [], [], []
        for y in selected:
            dx = 360/widths[y]
            columns = np.arange(int((west-.3)/dx),int(np.ceil((east+.3)/dx))+1)
            ids.extend(offsets[y]+columns)
            lon.extend(columns*dx)
            lat.extend(np.full(len(columns),latitudes[y]))
        ids,lat,lon = np.asarray(ids),np.asarray(lat),np.asarray(lon)
        count = int(offsets[-1])
    else:
        coords = cache / f"{dataset}.om"
        if not coords.exists():
            coords.write_bytes(request(f"data/{dataset}/static/coordinates.om")[2])
        reader = OmFileReader(str(coords))
        lat = reader.get_child_by_name("lat")[:].ravel()
        lon = reader.get_child_by_name("lon")[:].ravel()
        count = len(lat)
        ids = np.flatnonzero((lat >= south-.2) & (lat <= north+.2) & (lon >= west-.3) & (lon <= east+.3))
        lat,lon = lat[ids],lon[ids]
    if len(ids) < 3:
        raise ValueError("Insufficient native coverage")
    scale = np.cos(np.deg2rad((south+north)/2))
    x, y = display_points(bbox, nx, ny)
    points = np.column_stack((x*scale, y))
    tri = Delaunay(np.column_stack((lon*scale, lat)))
    simplex = tri.find_simplex(points)
    valid = simplex >= 0
    safe = np.maximum(0, simplex)
    transform = tri.transform[safe]
    weights = np.einsum("ijk,ik->ij", transform[:, :2], points-transform[:, 2])
    weights = np.column_stack((weights, 1-weights.sum(axis=1)))
    return count, ids, tri.simplices[safe], weights, valid


def read_variable(path, meta, variable, grid, native, target_times, points, interpolate=True):
    url = BASE + path + variable + ".om"
    # The wider Italian domain and extended GFS horizon touch more archive blocks.
    byte_budget = 40_000_000
    if len(points[0]) > NX * NY:
        if path.startswith("data_run/ncep_gfs013/"):
            byte_budget = 120_000_000
        elif path.startswith(("data_run/ecmwf_ifs/", "data_run/meteofrance_arome_france_hd/", "data_run/ncep_gfs025/")):
            byte_budget = 90_000_000
    remote = RangeFile(url,byte_budget=byte_budget)
    reader = OmFileReader.from_fsspec(remote, url)
    times = list(map(iso, meta["valid_times"]))
    offset = len(times) - reader.shape[-1]
    if offset not in (0, 1):
        raise ValueError(f"{variable}: inconsistent time dimension {reader.shape}")
    indices = [times.index(t)-offset for t in target_times]
    if min(indices) < 0:
        raise ValueError(f"{variable}: no data at first selected hour")
    ta, tb = min(indices), max(indices)+1
    sliced = np.asarray(indices)-ta
    if native is not None:
        count, ids, vertices, weights, valid = native
        if reader.shape[:-1] != (1, count):
            raise ValueError(f"Unexpected native layout {reader.shape}")
        groups = np.split(ids, np.flatnonzero(np.diff(ids) > 400)+1)
        parts = []
        for group in groups:
            left, right = int(group[0]), int(group[-1])+1
            q = reader[0:1, left:right, ta:tb][0]
            parts.append(q[group-left][:, sliced])
        values = np.concatenate(parts)
        result = np.einsum("ij,ijt->it", weights, values[vertices])
        result[~valid] = np.nan
        return result

    nx, ny, lon0, lat0, dx, dy = grid
    x, y = points
    columns, rows = (x-lon0)/dx, (y-lat0)/dy
    left, right = max(0, int(np.floor(columns.min()))), min(nx, int(np.ceil(columns.max()))+1)
    bottom, top = max(0, int(np.floor(rows.min()))), min(ny, int(np.ceil(rows.max()))+1)
    if right-left < 2 or top-bottom < 2:
        raise ValueError("Outside regular grid coverage")
    if reader.shape[:-1] == (ny, nx):
        if top-bottom > 2*len(np.unique(rows)):
            indices = np.unique(np.r_[np.floor(rows),np.ceil(rows)]).astype(int)
            row_axis = indices[(indices >= bottom) & (indices < top)]
            blocks = np.split(row_axis,np.flatnonzero(np.diff(row_axis)>1)+1)
            area = np.concatenate([reader[int(block[0]):int(block[-1])+1,left:right,ta:tb] for block in blocks])
        else:
            row_axis = np.arange(bottom,top)
            area = reader[bottom:top, left:right, ta:tb]
    elif reader.shape[:-1] == (1, nx*ny):
        row_axis = np.arange(bottom,top)
        area = np.stack([reader[0:1, row*nx+left:row*nx+right, ta:tb][0] for row in row_axis])
    else:
        raise ValueError(f"Unexpected regular layout {reader.shape}, expected {ny}x{nx}")
    axes = (row_axis,np.arange(left,right))
    query = np.column_stack((rows,columns))
    area = area[:, :, sliced]
    return interpolate_regular(axes,area,query) if interpolate else (axes,area,query)


def interpolate_regular(axes, values, query):
    return RegularGridInterpolator(axes,values,bounds_error=False,fill_value=np.nan)(query)


def archive_pending(error, path, gust_path):
    files = {BASE + prefix + name for prefix in (path, gust_path)
             for name in ("meta.json", *(field + ".om" for field in (U,V,G,SPEED,DIRECTION)))}
    if isinstance(error, HTTPError):
        return error.url in files and (error.code == 404 or error.code == 429 or 500 <= error.code < 600)
    # OmFileReader includes the URL when it wraps a short range read.
    return any(f"Incomplete range for {url}" in str(error) for url in files)


def published_grid_is_usable(origin, region, model, published, now):
    if not origin or not published:
        return False
    try:
        version = published["version"]
        if not timedelta(0) <= now - iso(published["run_utc"]) <= timedelta(hours=24):
            return False
        url = worker_grid_url(origin, region, f"{model}/{version}/manifest.json")
        with urlopen(url, timeout=15) as response:
            manifest = json.load(response)
        times = [iso(value) for value in manifest["valid_times"]]
        return bool(times and times[0] <= now and times[-1] >= now + timedelta(hours=2))
    except (OSError, KeyError, TypeError, ValueError):
        return False


def update(model, folder, now, region, published=None, origin=""):
    dataset, grid = MODELS[model]
    viewport = [-1.2,34.3,22,47.9] if region == "it" else BBOX
    regional = region == "it" and model in {"icon_d2","meteofrance_arome_france_hd"}
    # ICON-D2's irregular native domain is masked during interpolation. AROME's
    # documented rectangular domain ends at 16°E and starts at 37.5°N.
    bbox = [viewport[0],37.5,16,viewport[3]] if region == "it" and model == "meteofrance_arome_france_hd" else viewport
    nx,ny = (121,91) if region == "it" else (NX,NY)
    points = display_points(bbox,nx,ny)
    destination = folder / model
    pointer = destination / "latest.json"
    previous = json.loads(pointer.read_text()) if pointer.is_file() else {}
    if published and (not previous or iso(published["run_utc"]) > iso(previous["run_utc"])):
        previous = published
    errors, pending = [], []
    for path in archive_runs(dataset, now):
        gust_path = path
        try:
            meta = metadata(path)
            run = iso(meta["reference_time"])
            # DWD intermediate cycles only publish 30 hours. Select the most
            # recent main cycle to keep the full ICON-EU horizon on the map.
            if model == "icon_eu" and run.hour % 6 != 0:
                continue
            if previous:
                prior_run = iso(previous["run_utc"])
                suffix = "-v3" if model == "ecmwf_ifs" else "-v2"
                current_format = model not in UPDATED_GRID_MODELS or previous["version"].endswith(suffix)
                full_coverage = not previous["version"].endswith("-regional")
                # A complete ECMWF grid may precede the partial legacy run
                # currently shown in the public catalog.
                backfill_complete = model == "ecmwf_ifs" and not current_format
                if (run < prior_run and not backfill_complete) or (run == prior_run and current_format and full_coverage):
                    if errors or pending:
                        break
                    if run < prior_run and not full_coverage:
                        errors.append("Full-coverage replacement is not available yet")
                        break
                    return previous["run_utc"]
            variables = meta["variables"]
            vector_fields = [U, V] if U in variables and V in variables else [SPEED, DIRECTION]
            if any(field not in variables for field in vector_fields):
                raise ValueError("10 m wind unavailable")
            gust_path, gust_meta, gust_grid = path, meta, grid
            if model == "gfs_global":
                # The 0.13-degree archive lacks gust; use the 0.25-degree archive of the exact same run.
                gust_path = path.replace("/ncep_gfs013/", "/ncep_gfs025/")
                gust_meta = metadata(gust_path)
                if G not in gust_meta["variables"]:
                    print(model, "awaiting gust archive for", run.isoformat(), flush=True)
                    return None
                gust_grid = GFS_GUST_GRID
                if iso(gust_meta["reference_time"]) != run:
                    raise ValueError("GFS wind and gust runs differ")
            if G not in gust_meta["variables"]:
                raise ValueError("Gust unavailable")
            gust_times = set(map(iso, gust_meta["valid_times"]))
            first = now.replace(minute=0, second=0, microsecond=0) - timedelta(hours=2)
            times = forecast_times(model, meta["valid_times"], gust_times, run, first)
            if model == "ecmwf_ifs" and (not times or times[-1] < run + timedelta(hours=forecast_horizon(model, run))):
                print(model, "awaiting full archive for", run.isoformat(), flush=True)
                continue
            if len(times) < 8:
                raise ValueError("Forecast run incomplete")
            if dataset == "ecmwf_ifs" and "O1280" not in meta.get("crs_wkt",""):
                raise ValueError("Unexpected ECMWF grid definition")
            native = native_geometry(dataset, folder, bbox, nx, ny) if grid is None else None
            if vector_fields == [SPEED, DIRECTION]:
                # Convert bearings to vectors on the source grid before interpolating.
                axes, speed, query = read_variable(path,meta,SPEED,grid,native,times,points,interpolate=False)
                _, bearing, _ = read_variable(path,meta,DIRECTION,grid,native,times,points,interpolate=False)
                radians = np.deg2rad(bearing)
                u = interpolate_regular(axes,-speed*np.sin(radians),query)
                v = interpolate_regular(axes,-speed*np.cos(radians),query)
                gust = read_variable(gust_path,gust_meta,G,gust_grid,native,times,points)
            else:
                with ThreadPoolExecutor(max_workers=3) as pool:
                    fields = [pool.submit(read_variable,path,meta,field,grid,native,times,points) for field in vector_fields]
                    gust_field = pool.submit(read_variable,gust_path,gust_meta,G,gust_grid,native,times,points)
                    u, v = [field.result() for field in fields]
                    gust = gust_field.result()
            if np.mean(np.isfinite(u) & np.isfinite(v) & np.isfinite(gust)) < .05:
                raise ValueError("Insufficient forecast coverage")
            values = np.stack([u,v,np.maximum(gust,np.hypot(u,v))],axis=-1).transpose(1,0,2)
            valid = np.isfinite(values)
            ticks = np.full(values.shape,-32768,dtype="<i2")
            ticks[valid] = np.rint(values[valid]*19.438444924406).astype("<i2")
            suffix = "-v3" if model == "ecmwf_ifs" else "-v2"
            run_key = run.strftime("%Y%m%dT%H%MZ") + (suffix if model in UPDATED_GRID_MODELS else "")
            package = destination / run_key
            package.mkdir(parents=True,exist_ok=True)
            chunks = []
            for index in range(0,len(times),6):
                chunk = f"{index:03d}.bin.gz"
                (package / chunk).write_bytes(gzip.compress(ticks[index:index+6].tobytes(),compresslevel=5,mtime=0))
                chunks.append({"file":chunk,"start":index,"count":min(6,len(times)-index)})
            manifest = {
                "run_utc":run.isoformat(),"retrieved_utc":now.isoformat(),
                "valid_times":[t.isoformat() for t in times],"bbox":bbox,"viewport_bbox":viewport,"nx":nx,"ny":ny,
                "chunks":chunks,"dataset":dataset,"gust_dataset":gust_path.split("/")[1],
                "scale":.1,"missing":-32768,"model_id":model,
            }
            (package / "manifest.json").write_text(json.dumps(manifest))
            with tempfile.NamedTemporaryFile(mode="w",dir=destination,delete=False) as handle:
                json.dump({"run_utc":run.isoformat(),"version":run_key,"regional":regional},handle)
            Path(handle.name).replace(pointer)
            return run.isoformat()
        except (OSError, RuntimeError, ValueError, IndexError) as error:
            if archive_pending(error, path, gust_path):
                message = f"{path}: {error}"
                if isinstance(error, HTTPError):
                    message += f" ({error.url})"
                pending.append(message)
                print(model, "archive pending:", message, flush=True)
                if len(pending) >= 3:
                    break
                continue
            errors.append(f"{path}: {error}")
            print(model, errors[-1], flush=True)
            if len(errors) >= 3:
                break
    if pending and not errors and published_grid_is_usable(origin,region,model,published,now):
        print(model, "keeping the published grid and retrying next check", flush=True)
        return None
    if model == "ecmwf_ifs" and previous and not errors and not pending:
        return previous["run_utc"]
    raise RuntimeError("; ".join(errors + pending) or "No runs in archive")



def worker_grid_url(origin, region, endpoint):
    return origin.rstrip("/") + "/api/forecast-map/" + ("it/" if region == "it" else "") + endpoint


def read_published_grids(origin, region):
    url = worker_grid_url(origin, region, "catalog")
    with urlopen(url, timeout=15) as response:
        return json.load(response)["models"]


def publish_grid(cache, origin, region, model, published, token):
    pointer = json.loads((cache / model / "latest.json").read_text())
    version = pointer["version"]
    if published.get(model, {}).get("version") == version:
        return
    package = cache / model / version
    manifest = json.loads((package / "manifest.json").read_text())
    chunks = {}
    for chunk in manifest["chunks"]:
        filename = chunk["file"]
        raw = (package / filename).read_bytes()
        expected = manifest["nx"] * manifest["ny"] * 6 * chunk["count"]
        if len(gzip.decompress(raw)) != expected:
            raise ValueError(f"{model}: invalid chunk length in {filename}")
        chunks[filename] = base64.b64encode(raw).decode("ascii")
    # Keep the full spatial grid within the production Worker's request limit.
    # Drop the latest hours first so current conditions remain available.
    while True:
        payload = json.dumps({
            "model": model, "version": version, "regional": pointer.get("regional", False),
            "manifest": manifest, "chunks": chunks,
        }, separators=(",", ":")).encode()
        if len(payload) <= 5_000_000:
            break
        if len(manifest["chunks"]) <= 2:
            raise ValueError(f"{model}: forecast package exceeds the upload limit")
        removed = manifest["chunks"].pop()
        del chunks[removed["file"]]
        del manifest["valid_times"][removed["start"]:]
    print(model, "uploading", len(manifest["valid_times"]), "frames", len(payload), "bytes", flush=True)
    # Use the same HTTP client as the existing forecast ingest runner.
    client = """
      const parts = [];
      for await (const part of process.stdin) parts.push(part);
      const response = await fetch(process.argv[1], {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + process.env.FORECAST_INGEST_TOKEN,
          'content-type': 'application/json',
        },
        body: Buffer.concat(parts),
        signal: AbortSignal.timeout(35000),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw Error('Map ingest HTTP ' + response.status +
          (payload.error ? ': ' + payload.error : ''));
      }
      console.log(await response.text());
    """
    sent = subprocess.run(
        ["node", "--input-type=module", "-e", client, worker_grid_url(origin, region, "ingest")],
        input=payload, stdout=subprocess.PIPE, check=True, timeout=40,
    )
    result = json.loads(sent.stdout)
    if result.get("version") != version:
        raise ValueError(f"{model}: unexpected publish acknowledgement")
    print(model, "published", version, flush=True)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache",type=Path,required=True)
    parser.add_argument("--model",choices=MODELS,action="append")
    parser.add_argument("--region",choices=("nl","it"),default="nl")
    parser.add_argument("--upload",action="store_true")
    args = parser.parse_args()
    args.cache.mkdir(parents=True,exist_ok=True)
    lock = (args.cache / ".refresh.lock").open("a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("Forecast map refresh already running",flush=True)
        return 0
    origin = os.environ.get("WORKER_URL", "")
    token = os.environ.get("FORECAST_INGEST_TOKEN", "")
    if args.upload and (not origin.startswith("https://") or len(token) < 32):
        parser.error("--upload requires an HTTPS WORKER_URL and FORECAST_INGEST_TOKEN")
    published = read_published_grids(origin,args.region) if args.upload else {}
    now = datetime.now(timezone.utc)
    selected = args.model or [model for model in MODELS if (
        model in ITALY_MODEL_IDS if args.region == "it" else model != "meteofrance_arpege_europe"
    )]
    failures = 0
    with ThreadPoolExecutor(max_workers=2 if args.region == "it" else 6) as pool:
        jobs = {model:pool.submit(update,model,args.cache,now,args.region,published.get(model),origin) for model in selected}
        for model,job in jobs.items():
            try:
                run = job.result()
                if run is None:
                    continue
                print(model,run,flush=True)
                pointer = args.cache/model/"latest.json"
                if args.upload and pointer.is_file() and json.loads(pointer.read_text())["run_utc"] == run:
                    publish_grid(args.cache,origin,args.region,model,published,token)
            except Exception as error:
                failures += 1
                print(model,error,flush=True)
    # A previous grid can keep serving users, but any failed check needs retry.
    return 75 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
