import { mkdir, writeFile } from 'node:fs/promises';
import { plannerForSnapshot, scoreKpi, scoreVote, scoringVersion } from './planner.mjs';

const base = 'https://wind2plane.alessandrosilvestri9.chatgpt.site';
const localDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit',
});
const capturedAt = new Date();
const tomorrow = new Date(localDate.format(capturedAt) + 'T12:00:00Z');
tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
const target = tomorrow.toISOString().slice(0, 10);

async function get(path) {
  const response = await fetch(base + path, {signal: AbortSignal.timeout(20000), cache: 'no-store'});
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}
const [snapshot, catalog] = await Promise.all([get('/api/forecast'), get('/spots.json')]);
const {compute, models, weightedMean, weightedDirection, resultBlocked} = plannerForSnapshot(snapshot);
const indices = new Map(snapshot.spot_ids.map((id, index) => [id, index]));
const toIso = ms => Number.isFinite(ms) ? new Date(ms).toISOString() : '';
const clock = h => String(h).padStart(2, '0') + ':00';
const commonFields = ['forecast_date_ams','forecast_hour_ams','spot_id','spot','model','model_run_utc',
  'wind_mean_kn','gust_kn','wind_direction_deg','gust_source','captured_at_utc','site_updated_at_utc','planner_version'];
const hourly = [commonFields];
const sessions = [['forecast_date_ams','spot_id','spot','window_start_ams','window_end_ams',
  'wind_mean_kn','average_gust_kn','direction_range','direction_ratings','confidence','models','score_100','vote_10',
  'verdict','captured_at_utc','site_updated_at_utc','planner_version','minimum_duration_hours']];

for (const spot of catalog.spots) {
  const index = indices.get(spot.id);
  if (index == null) throw new Error('Spot missing from site snapshot: ' + spot.id);
  const result = compute(spot, index, target, 2);
  const window = result.best;
  const verdict = result.state === 'closed' ? 'Closed' : !window ? 'Unavailable'
    : result.assessment.uncertain ? 'Uncertain' : resultBlocked(result) ? 'Outside sector'
    : scoreKpi(window.sessionScore);
  const scored = window?.g > 15 && !['Uncertain', 'Outside sector'].includes(verdict);
  const ratings = [...new Set((result.validModels ?? []).flatMap(model => model.compatibilities.map(c => c.label)))];
  const provenance = [capturedAt.toISOString(), toIso(snapshot.time), scoringVersion];
  sessions.push([target,spot.id,spot.name,window && clock(window.hs[0].hour),
    window && clock(window.hs.at(-1).hour + 1),window?.w,window?.g,result.directionStats?.range,
    ratings.join(' / '),result.confidence,result.validModels?.length,scored ? window.sessionScore : '',
    scored ? scoreVote(window.sessionScore).replace(',', '.') : '',verdict,...provenance,2]);

  const feeds = models.map(model => {
    const feed = snapshot.feeds[model.id]?.[index];
    const hourly = feed?.hourly;
    return {model, feed, hourly, times: new Map(hourly?.time?.map((t, i) => [t, i]) ?? [])};
  });
  for (let h = 0; h < 24; h++) {
    const time = target + 'T' + clock(h);
    const members = [];
    for (const {model, feed, hourly: series, times} of feeds) {
      const i = times.get(time);
      const w = series?.wind_speed_10m?.[i], g = series?.wind_gusts_10m?.[i], d = series?.wind_direction_10m?.[i];
      const source = feed?.gust_source?.[i];
      hourly.push([target,clock(h),spot.id,spot.name,model.id,
        toIso(snapshot.modelMeta[model.id]?.last_run_initialisation_time * 1000),w,g,d,
        source === 1 ? 'NOAA' : source === 2 ? 'Open-Meteo' : '',...provenance]);
      if ([w,g,d].every(Number.isFinite) && g >= w) members.push({w,g,d,weight:model.weight});
    }
    hourly.push([target,clock(h),spot.id,spot.name,'wind2plane_ensemble','',
      weightedMean(members,'w'),weightedMean(members,'g'),weightedDirection(members),'',...provenance]);
  }
}
if (!hourly.slice(1).some(row => Number.isFinite(row[6]))) throw new Error('No forecast data for ' + target);
const csv = rows => rows.map(row => row.map(value => {
  const str = value == null ? '' : String(value);
  return /[",\r\n]/.test(str) ? '"' + str.replaceAll('"', '""') + '"' : str;
}).join(',')).join('\r\n') + '\r\n';

await mkdir('forecast-export', {recursive:true});
await Promise.all([
  writeFile(`forecast-export/${target}-hourly.csv`, csv(hourly)),
  writeFile(`forecast-export/${target}-sessions.csv`, csv(sessions)),
]);
console.log(`${target}: ${sessions.length - 1} spots, ${hourly.length - 1} hourly rows.`);
