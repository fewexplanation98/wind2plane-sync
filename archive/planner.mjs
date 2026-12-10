// Planner calculation copied from Wind2Plane Site commit 02bd241.
import { readFileSync } from 'node:fs';
import { avg, band, circular, compatibility, configureScoring, gustiness,
  isPlanableScore, modelSessionWindow, scoreKpi, scoreVote, travelPenalty, windScore } from './engine.mjs';

export const scoringVersion = '02bd241';
configureScoring(JSON.parse(readFileSync(new URL('./scoring.json', import.meta.url))));
const num = value => value.toFixed(1);

export function plannerForSnapshot({feeds: data, modelMeta}) {
  const models=[{id:'knmi_harmonie_arome_netherlands',name:'HARMONIE · KNMI',color:'#1d6a58',weight:1.4,meta:'knmi_harmonie_arome_netherlands',horizon:'about 2.5 days'},{id:'meteofrance_arome_france_hd',name:'AROME HD',color:'#c06f4f',weight:1.2,meta:'meteofrance_arome_france_hd',horizon:'about 2 days'},{id:'icon_d2',name:'ICON-D2',color:'#87a845',weight:1.2,meta:'dwd_icon_d2',horizon:'about 2 days'},{id:'icon_eu',name:'ICON-EU',color:'#8299c1',weight:1.05,meta:'dwd_icon_eu',horizon:'about 5 days'},{id:'ecmwf_ifs',name:'ECMWF IFS HRES',color:'#d5a357',weight:1,meta:'ecmwf_ifs',horizon:'up to 15 days'},{id:'gfs_global',name:'GFS Global',color:'#b183a8',weight:1,meta:'ncep_gfs013',horizon:'up to 16 days'}];
  function hoursFor(index,m,targetDate,daylightOnly=false){let raw=data[m.id]?.[index]?.hourly;if(!raw)return[];let month=Number(targetDate.slice(5,7)),winter=month>=11||month<=2;return raw.time.flatMap((t,i)=>{let w=raw.wind_speed_10m?.[i],g=raw.wind_gusts_10m?.[i],d=raw.wind_direction_10m?.[i],hour=Number(t.slice(11,13));if(!t.startsWith(targetDate)||raw.is_day?.[i]!==1||(!daylightOnly&&winter&&(hour<10||hour>15))||![w,g,d].every(Number.isFinite))return[];return[{hour,w,g,d,t}]})}
  function isClosed(s,targetDate){if(!s.seasonal_closure)return false;let md=targetDate.slice(5);return md>=s.seasonal_closure.start||md<=s.seasonal_closure.end}
  const angleDiff=(a,b)=>Math.abs((a-b+540)%360-180);
  function directionStats(values){if(!values.length)return{main:null,range:'—',spread:null};let center=circular(values),offsets=values.map(v=>({v,o:((v-center+540)%360)-180})).sort((a,b)=>a.o-b.o),trim=Math.floor(offsets.length*.1),core=offsets.slice(trim,offsets.length-trim||offsets.length),lo=core[0],hi=core.at(-1),counts=new Map();for(const v of values){let k=band(v);counts.set(k,(counts.get(k)||0)+1)}let main=[...counts].sort((a,b)=>b[1]-a[1]||angleDiff(sectorsAngle(a[0]),center)-angleDiff(sectorsAngle(b[0]),center))[0][0],a=band(lo.v),b=band(hi.v);return{main,range:a===b?a:`${a}–${b}`,spread:hi.o-lo.o}}
  function weightedMean(values,key){let valid=values.filter(x=>Number.isFinite(x[key])&&Number.isFinite(x.weight));return valid.length?valid.reduce((s,x)=>s+x[key]*x.weight,0)/valid.reduce((s,x)=>s+x.weight,0):null}
  function weightedDirection(values){let valid=values.filter(x=>Number.isFinite(x.d)&&Number.isFinite(x.weight));if(!valid.length)return null;let y=valid.reduce((s,x)=>s+Math.sin(x.d*Math.PI/180)*x.weight,0),x=valid.reduce((s,v)=>s+Math.cos(v.d*Math.PI/180)*v.weight,0);return(Math.atan2(y,x)*180/Math.PI+360)%360}
  function sectorsAngle(s){return ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'].indexOf(s)*22.5}
  function runTime(ts){return Number.isFinite(ts)?new Intl.DateTimeFormat('en-GB',{timeZone:'UTC',day:'2-digit',month:'short',hour:'2-digit',hour12:false}).format(new Date(ts*1000)).replace(',','')+'Z':null}
  function runLabel(m){let meta=modelMeta[m.id],run=runTime(meta?.last_run_initialisation_time);return run||'Run unavailable'}
  function ensembleWindow(s,forecasts,min){let starts=[...new Set(forecasts.flatMap(m=>m.hours.map(h=>h.hour)))].sort((a,b)=>a-b),candidates=[];for(const start of starts)for(let n=min;n<=5;n++){let members=forecasts.flatMap(m=>{let hs=Array.from({length:n},(_,i)=>m.hours.find(h=>h.hour===start+i));if(hs.some(x=>!x))return[];let scored=modelSessionWindow(s,hs,m.id);return scored?[{...m,...scored}]:[]});if(!members.length)continue;let w=weightedMean(members,'w'),g=weightedMean(members,'g');candidates.push({hs:members[0].hs,score:Math.round(weightedMean(members,'score')),w,g,d:circular(members.map(x=>x.d)),useful:Math.round(weightedMean(members,'useful')),bonus:weightedMean(members,'bonus'),raw:weightedMean(members,'raw'),provisional:members.some(x=>x.provisional),members,modelIds:members.map(x=>x.id),gustiness:gustiness(w,g)})}if(!candidates.length)return null;let maxMembers=Math.max(...candidates.map(x=>x.members.length));return candidates.filter(x=>x.members.length===maxMembers).sort((a,b)=>b.score-a.score||b.hs.length-a.hs.length)[0]}
  function compute(s,index,targetDate,min=2,period='all'){let forecasts=models.map(m=>({...m,hours:hoursFor(index,m,targetDate).filter(h=>period==='all'||(period==='am'?h.hour<12:h.hour>=12))})),closed=isClosed(s,targetDate),candidate=ensembleWindow(s,forecasts,min);if(!candidate)return{s,index,targetDate,forecasts,best:null,weather:null,reason:closed?'Winter closure · 15 Oct–15 Apr':'No continuous daylight-valid forecast window',state:closed?'closed':'missing'};candidate.sessionScore=candidate.score;candidate.travelPenalty=travelPenalty(s.minutes);candidate.recommendationScore=Math.max(0,candidate.sessionScore-candidate.travelPenalty);let best=closed?null:candidate,weather=candidate;let comparisons=forecasts.map(m=>{let hs=weather.hs.map(h=>m.hours.find(x=>x.hour===h.hour));if(hs.some(x=>!x))return{...m,valid:false};let scored=modelSessionWindow(s,hs,m.id);return scored?{...m,...scored,valid:true,cs:hs.map(h=>compatibility(s,h.d)),run:runLabel(m)}:{...m,valid:false}});let valid=comparisons.filter(m=>m.valid&&candidate.modelIds.includes(m.id)),windValues=valid.map(m=>m.w),gustValues=valid.map(m=>m.g),windMin=windValues.length?Math.min(...windValues):null,windMax=windValues.length?Math.max(...windValues):null,spread=valid.length>1?windMax-windMin:null,gustSpread=valid.length>1?Math.max(...gustValues)-Math.min(...gustValues):null,dir=directionStats(valid.flatMap(m=>m.hs.map(h=>h.d))),avgCompat=avg(valid.flatMap(m=>m.cs.map(c=>c.m))),directionQuality=avgCompat>=.95?'Ideal':avgCompat>=.82?'Good':avgCompat>=.6?'Usable':avgCompat>=.3?'Disturbed':'Outside sector';let directionLevel=dir.spread==null?'Low':dir.spread<=22.5?'High':dir.spread<=45?'Medium':'Low',windLevel=spread==null?'Low':spread<=2?'High':spread<=4?'Medium':'Low',gustLevel=gustSpread==null?'Low':gustSpread<=4?'High':gustSpread<=7?'Medium':'Low',coverageLevel=valid.length>=4?'High':valid.length>=3?'Medium':'Low',levels={High:2,Medium:1,Low:0},components={wind:windLevel,direction:directionLevel,coverage:coverageLevel},limiting=Object.entries(components).sort((a,b)=>levels[a[1]]-levels[b[1]])[0],confidence=limiting[1],modelNames=valid.map(m=>m.name),confidenceReason=coverageLevel==='Low'?`${valid.length}/6 · ${modelNames.join(', ')}`:directionLevel==='Low'?`directions vary ${dir.range}`:windLevel==='Low'?`wind forecasts differ by ${num(spread)} kn`:gustLevel==='Low'?`gust forecasts differ by ${num(gustSpread)} kn; wind/direction agree`:`${valid.length}/6 models · wind within ${num(spread)} kn`;let reason=closed?'Winter closure · 15 Oct–15 Apr':s.id==='ijmuiden'&&best.hs.every(h=>compatibility(s,h.d).m===.15)?'Outside your freestyle sector':best.provisional?'Provisional direction rating · local validation pending':'';return{s,index,targetDate,forecasts,best,weather,assessment:sessionAssessment(s,valid),ref:{name:'Weighted ensemble'},comparisons,validModels:valid,spread,gustSpread,windMin,windMax,directionStats:{...dir,main:valid.length?band(weightedDirection(valid)):dir.main},directionQuality,confidence,confidenceReasons:[confidenceReason],reason,state:closed?'closed':'scored'};}
  const blockedClasses=new Set(['outside_sector','avoid','unsafe']);
  const compatibilityBlocked=c=>(c?.mix||[{classification:c?.classification}]).every(x=>blockedClasses.has(x.classification));
  const resultBlocked=r=>Boolean(r.assessment?.outside);
  const modelBlocked=v=>v?.compatibilities?.every(compatibilityBlocked);
  const isBelowDisplayScore = score => Number.isFinite(score) && Number(scoreVote(score).replace(',', '.')) < 4;
  const windowWindScore = window => avg((window?.hs ?? [])
    .filter(hour => hour.g >= hour.w).map(hour => windScore(hour.w, hour.g)));
  const isLowWindWindow = window => isBelowDisplayScore(windowWindScore(window));
  const modelShowsOutsideSector = model =>
    Boolean(model?.compatibilities?.length) &&
    model.compatibilities.every(direction=>direction.classification==='outside_sector' || direction.label==='Outside sector');

  function overviewSectorIsOutside(spot, sector) {
    const index = 'N NNE NE ENE E ESE SE SSE S SSW SW WSW W WNW NW NNW'.split(' ').indexOf(sector);
    return index >= 0 && compatibility(spot,index*22.5).classification === 'outside_sector';
  }

  function sessionAssessment(spot, members) {
    const groups = {planable: [], outside: [], low: [], skip: [], other: []};
    let usableWindOutside = 0;
    let suitableSectorScores = 0;
    const outsideModels = [];
    const insideModels = [];
    const weakWindModels = [];
    const skippedModels = [];
    const usableWindModels = [];
    let bestPlanableScore = -Infinity;
    for (const model of members) {
      const sector = directionStats(model.hs.map(hour => hour.d)).main;
      const outside = modelShowsOutsideSector(model) ||
        overviewSectorIsOutside(spot, sector) ||
        modelBlocked(model);
      (outside ? outsideModels : insideModels).push(model);
      const lowWind = isLowWindWindow(model);
      if (!lowWind) {
        usableWindModels.push(model);
        if (outside) usableWindOutside++;
      }
      const group = outside ? 'outside' : lowWind ? 'low' :
        isPlanableScore(model.score) ? 'planable' : scoreKpi(model.score) === 'Skip' ? 'skip' : 'other';
      groups[group].push(model.name);
      if (!outside && !lowWind && model.score >= 60) suitableSectorScores++;
      if (lowWind) weakWindModels.push(model);
      if (group === 'skip') skippedModels.push(model);
      if (group === 'planable') bestPlanableScore = Math.max(bestPlanableScore, model.score);
    }
    const {planable, outside, low} = groups;
    const qualifyingMinority = count => count > 0 && count * 4 >= members.length &&
      count * 3 < members.length * 2;
    const sectorDisagreement = usableWindOutside > 0 && qualifyingMinority(suitableSectorScores);
    const windDisagreement = qualifyingMinority(planable.length) &&
      [...weakWindModels, ...skippedModels].some(model => bestPlanableScore - model.score >= 30);
    const separatesWindScenarios = (strong, weak) =>
      angleDiff(strong.d, weak.d) >= 90 && strong.g - weak.g >= 10;
    const hasSupport = count => count > 0 && count * 4 >= members.length;
    const combinedDisagreement =
      hasSupport(usableWindModels.filter(strong => weakWindModels.some(weak => separatesWindScenarios(strong, weak))).length) &&
      hasSupport(weakWindModels.filter(weak => usableWindModels.some(strong => separatesWindScenarios(strong, weak))).length);
    const uncertain = sectorDisagreement || windDisagreement || combinedDisagreement;
    const uncertainSectors = uncertain && (sectorDisagreement || combinedDisagreement)
      ? [...new Set(members.map(model => band(model.d)))] : [];
    const reason = [sectorDisagreement ? 'Mixed directions'
      : planable.length && `${planable.length} model${planable.length === 1 ? '' : 's'} planable`,
      outside.length && `${outside.length} outside sector`, low.length && `${low.length} low wind`,
      windDisagreement && groups.skip.length && `${groups.skip.length} skip`].filter(Boolean).join(' · ');
    const outsideLow = members.filter(model => outside.includes(model.name) && isLowWindWindow(model)).map(model=>model.name);
    const detail = [[planable,'Planable'], [outside,'Outside sector'], [low,'Low wind'], [windDisagreement ? groups.skip : [],'Skip']]
      .filter(([names]) => names.length).map(([names,label]) => label + ' — ' + names.join(', ')).join(' · ') +
      (outsideLow.length ? ' · Also low wind — '+outsideLow.join(', ') : '');
    const outsideDirection = weightedDirection(outsideModels);
    const insideDirection = weightedDirection(insideModels);
    const directionSplit = Number.isFinite(outsideDirection) && Number.isFinite(insideDirection) &&
      angleDiff(outsideDirection, insideDirection) >= 45;
    return {
      uncertain,
      uncertainSectors,
      outsideCount: outside.length,
      splitSectors: directionSplit ? [band(outsideDirection), band(insideDirection)] : null,
      mixedDirections: outside.length > 0 && outside.length < members.length,
      outside: usableWindModels.length > 0 && usableWindOutside === usableWindModels.length,
      reason,
      detail,
    };
  }

  return {compute, models, weightedMean, weightedDirection, resultBlocked};
}

export {scoreKpi, scoreVote};
