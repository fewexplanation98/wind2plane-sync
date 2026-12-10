export const sectors=['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'];
export const band=d=>sectors[Math.round(d/22.5)%16];
export const avg=a=>a.length?a.reduce((s,v)=>s+v,0)/a.length:null;
export const circular=a=>(Math.atan2(avg(a.map(d=>Math.sin(d*Math.PI/180))),avg(a.map(d=>Math.cos(d*Math.PI/180))))*180/Math.PI+360)%360;
let scoringRules={unlisted_direction_policy:{multiplier:.15},gustiness:{bands:[]},score_kpi:{labels:[]}};
export function configureScoring(rules){scoringRules=rules;}
export function compatibility(s,d){
 if (s.sector_ratings) {
  const sector = Number.isFinite(d) ? band((d % 360 + 360) % 360) : null;
  if (s.blocked_sectors?.includes(sector)) {
    return {classification:'unsafe',label:'Local safety restriction',m:null,key:'bad',provisional:false};
  }
  const rating = s.sector_ratings[sector];
  const classes = {ideal:['excellent','Ideal',1],good:['good','Good',.9],usable:['usable','Usable',.7],poor:['poor','Disturbed',.4],outside:['outside_sector','Outside sector',.15]};
  const [classification,label,m] = classes[rating] ?? ['outside_sector','Unknown direction',null];
  return {classification,label,m,key:m>=.7?'good':m==null||m<=.15?'bad':'poor',provisional:m==null};
 }
 const b=band(d);let rules=s.id==='ijmuiden'?s.directions.user_freestyle_requirement:s.directions;
 const classify = sector => {
  const rating = Object.entries(rules || {}).find(([, bands]) => Array.isArray(bands) && bands.includes(sector))?.[0];
  return !rating || rating === 'outside' ? 'outside_sector' : rating;
 };
 const pos=((d%360)+360)%360/22.5,lo=Math.floor(pos)%16,hi=(lo+1)%16,t=pos-Math.floor(pos),loBand=sectors[lo],hiBand=sectors[hi],loClass=classify(loBand),hiClass=classify(hiBand),hard=new Set(['avoid','unsafe']);
 let mix;if(loClass===hiClass||t===0)mix=[{classification:loClass,weight:1}];else if(hard.has(loClass)||hard.has(hiClass))mix=[{classification:t<.5?loClass:hiClass,weight:1}];else mix=[{classification:loClass,weight:1-t},{classification:hiClass,weight:t}];
 const displayWeight={excellent:1,good:.9,usable:.7,conditional:.7,poor:.4,outside_sector:.15,avoid:.15,unsafe:0},m=mix.reduce((sum,x)=>sum+(displayWeight[x.classification]??.15)*x.weight,0),classification=mix.slice().sort((a,b)=>b.weight-a.weight)[0].classification,matchedBand=t<.5?loBand:hiBand,evidence=s.direction_provenance?.[matchedBand];
 const labels={excellent:'Ideal',good:'Good',usable:'Usable',conditional:'Conditional',poor:'Disturbed',outside_sector:'Outside sector',avoid:'Avoid',unsafe:'Unsafe'};
 return{label:evidence?.label||labels[classification],classification,m,mix,key:m>=.7?'good':m<=.15?'bad':'poor',provisional:evidence?.status==='inferred',evidence_status:evidence?.status||'plugin_rule'};
}

const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));

const softplus=(x,k)=>k*Math.log1p(Math.exp(x/k));
const gaussian=(w,g,cw,cg,sw,sg,a)=>a*Math.exp(-.5*((w-cw)/sw)**2-.5*((g-cg)/sg)**2);
const means = [0,4,7,8,10,12,15,18,19,20,30];
const gusts = [0,5,13,17,18,19,20,21,22,23,24,26,27,38];
const surface = [
  [0,1,6,9,10,11,12,13,14,15,16,18,19,23],
  [0,8,13,18,20,23,26,29,32,35,38,43.333333333333,46,53],
  [0,9.5,20.5,27.75,30.5,34.25,38,41.75,45.5,49.25,53,58.333333333333,63,68],
  [0,10,23,31,34,38,42,46,50,56,58,63.333333333333,66,73],
  [0,12,30,35,38,42,46,50,54,58,66,68.666666666667,72,80],
  [0,14,34,37,40,44,48,52,56,60,66.32,72.666666666667,77,86],
  [0,17,39,45,48,52,56,60,64,68,72,84,87,92],
  [0,20,44,52,56,59,62,65,67,69,74,88,93,96],
  [0,21,46,54,58,61,64,67,69,72,78,89.666666666667,96,98],
  [0,22,48,56,60,63,66,69,72,76,81,93.666666666667,100,100],
  [0,22,48,56,60,63,66,69,72,76,81,93.666666666667,100,100]
];
function interpolate(x, stops, value) {
  const upper = stops.findIndex(stop => x <= stop);
  if (upper <= 0) return value(upper < 0 ? stops.length - 1 : 0);
  const lower = upper - 1;
  const fraction = (x - stops[lower]) / (stops[upper] - stops[lower]);
  return value(lower) * (1 - fraction) + value(upper) * fraction;
}
const lightWindSource = [0, 4, 8.2, 10.5, 15.75, 25, 33, 37, 50];
const lightWindTarget = [0, 8, 12, 25, 35, 44, 46, 48, 50];
export const isLowWind = (mean, gust) => Number.isFinite(mean) && Number.isFinite(gust) &&
  mean >= 0 && gust >= mean && (mean < 4 || gust < 13);

export function windScore(mean, gust) {
  if (!Number.isFinite(mean) || !Number.isFinite(gust) || mean < 0 || gust < mean) return NaN;
  const base = interpolate(mean, means, row => interpolate(gust, gusts, col => surface[row][col]));
  const gustInfluence = Math.min(1, Math.max(0, (gust - 22) / 2));
  const lightMean = clamp((13.25 - mean) / 3.25, 0, 1);
  const lightMeanInfluence = lightMean * lightMean * (3 - 2 * lightMean);
  const lightWindAdjustment = 4 * gustInfluence * lightMeanInfluence * Math.min(1, mean / 4);
  const score = clamp(base - lightWindAdjustment - 1.5 * Math.max(0, gust - 38) - 1.45 * Math.max(0, mean - 30), 0, 100);
  return score < 50 ? interpolate(score, lightWindSource, index => lightWindTarget[index]) : score;
}
export function gustiness(w,g){if(!Number.isFinite(w)||!Number.isFinite(g)||w<=0)return{delta:null,ratio:null,relativeDelta:null,label:'unavailable',penalty:0};let delta=Math.max(0,g-w),ratio=g/w,relativeDelta=delta/w,bands=scoringRules.gustiness?.bands||[];let selected=bands.find(b=>b.max_relative_delta==null||relativeDelta<=b.max_relative_delta)||bands.at(-1)||{label:'stable'};return{delta,ratio,relativeDelta,label:selected.label,penalty:0};}
function classAdjusted(value,classification){let rules=scoringRules.direction_adjustment||{};if(classification==='unsafe')return 0;if(['outside_sector','avoid'].includes(classification))return Math.min(rules.outside_sector?.score_cap??15,value*(rules.outside_sector?.multiplier??.15));let deduction=rules.valid_sectors?.[classification]??({excellent:0,good:2,usable:8,conditional:8,poor:20}[classification]??8);return Math.max(0,value-deduction)}
function directionAdjusted(value,c){return(c.mix||[{classification:c.classification,weight:1}]).reduce((sum,x)=>sum+classAdjusted(value,x.classification)*x.weight,0)}
export function sessionWindow(s,hs){if(!hs?.length||hs.some(h=>h.g<h.w))return null;let cs=hs.map(h=>compatibility(s,h.d));if(cs.some(c=>c.m===null))return null;let windScores=hs.map(h=>windScore(h.w,h.g)),useful=hs.filter((h,i)=>!['outside_sector','avoid','unsafe'].includes(cs[i].classification)&&windScores[i]>=60);let hourly=hs.map((h,i)=>directionAdjusted(windScores[i],cs[i])),raw=avg(hourly),allValid=cs.every(c=>!['outside_sector','avoid','unsafe'].includes(c.classification)),bonus=allValid&&useful.length===hs.length?({2:0,3:1,4:2,5:3}[hs.length]||0):0,classes=cs.flatMap(c=>(c.mix||[{classification:c.classification}]).map(x=>x.classification)),ceilings=scoringRules.direction_adjustment?.window_score_ceiling_after_duration_bonus||{excellent:100,good:95,usable:85,conditional:85},validCaps=classes.filter(c=>ceilings[c]!=null).map(c=>ceilings[c]),cap=validCaps.length?Math.min(...validCaps):100,score=Math.round(Math.max(0,Math.min(cap,raw+bonus))),w=avg(hs.map(h=>h.w)),g=avg(hs.map(h=>h.g));return{hs,score,provisional:cs.some(c=>c.provisional),w,g,d:circular(hs.map(h=>h.d)),useful:useful.length,bonus,raw,hourly,compatibilities:cs,gustiness:gustiness(w,g)};}
export function modelSessionWindow(spot, hours, modelId) {
  if (modelId !== 'gfs_global' || !hours.some(hour => hour.g < hour.w)) return sessionWindow(spot, hours);
  // Keep the entire weather series. Score only the trustworthy hours, with no
  // duration bonus for an interrupted window.
  const valid = hours.filter(hour => hour.g >= hour.w);
  const scored = sessionWindow(spot, valid);
  if (!scored) return null;
  return {...scored, hs:hours, score:scored.score-scored.bonus, bonus:0,
    gustAnomalies:hours.length-valid.length};
}
export function bestWindow(s,hours,min=2){let best=null;for(let start=0;start<hours.length;start++)for(let n=min;n<=5;n++){let hs=hours.slice(start,start+n);if(hs.length!==n||hs.some((h,i)=>i&&h.hour!==hs[i-1].hour+1))continue;let candidate=sessionWindow(s,hs);if(candidate&&(!best||candidate.score>best.score||(candidate.score===best.score&&n>best.hs.length)))best=candidate;}return best;}
export const isPlanableScore = score => Math.round(score) >= 63;
export const scoreVote = score => String(Math.round(Math.round(score) / 5) / 2).replace('.', ',');
export const scoreKpi = score => score >= 85 ? 'Excellent' : score >= 70 ? 'Great' :
  isPlanableScore(score) ? 'Planable' : score >= 53 ? 'Marginal' : 'Skip';
export const travelBand=m=>!Number.isFinite(m)?'unknown':m<=30?'green':m<=45?'orange':'red';
export function travelPenalty(m){if(!Number.isFinite(m))return 0;let band=(scoringRules.travel_adjustment?.bands||[]).find(b=>(b.min_minutes_exclusive==null||m>b.min_minutes_exclusive)&&(b.max_minutes==null||m<=b.max_minutes));return band?.penalty_points||0;}

export const forecastCacheKey=(spots,date)=>'windsurf-v16-'+date+'-'+JSON.stringify(spots.map(s=>[s.id,s.location.lat,s.location.lon]));
