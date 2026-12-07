// Read-only model-update timing probe.
// Writes one JSON/CSV sample per execution as GitHub Actions artifacts.
import {writeFileSync,mkdirSync,appendFileSync} from "node:fs";
const date=new Date();
const models=[
 ["HARMONIE NL","knmi_harmonie_arome_netherlands"],
 ["AROME HD","meteofrance_arome_france_hd"],
 ["ICON-D2","dwd_icon_d2"],
 ["ICON-EU","dwd_icon_eu"],
 ["ECMWF IFS","ecmwf_ifs"],
 ["GFS 0.13","ncep_gfs013"],
 ["GFS 0.25 (gusts)","ncep_gfs025"],
];
const formatDate = epoch => typeof epoch==="number"&&Number.isFinite(epoch)?new Date(epoch*1000).toISOString():null;
async function probe([label,id]) {
 const url="https://api.open-meteo.com/data/"+id+"/static/meta.json?monitor="+Date.now();
 try {
  const response=await fetch(url,{headers:{"cache-control":"no-cache"},signal:AbortSignal.timeout(15000)});
  const body=await response.json().catch(()=>({}));
  return {model:label,meta_id:id,status:response.status,run_utc:formatDate(body.last_run_initialisation_time),
    published_utc:formatDate(body.last_run_availability_time),first_seen_utc:date.toISOString(),
    error:response.ok?null:JSON.stringify(body).slice(0,200)};
 } catch(e) {return {model:label,meta_id:id,status:null,run_utc:null,published_utc:null,first_seen_utc:date.toISOString(),error:String(e)};}
}
const records=await Promise.all(models.map(probe));
let siteRuns={},siteError=null;
const worker=(process.env.WORKER_URL??"").replace(/\/+$/,"");
const token=process.env.FORECAST_INGEST_TOKEN??"";
if(worker && token) {
 try {
  const resp=await fetch(worker+"/api/forecast/ingest",{
   headers:{authorization:"Bearer "+token},signal:AbortSignal.timeout(15000)
  });
  if(!resp.ok) throw new Error("Worker state HTTP "+resp.status);
  const state=await resp.json();
  siteRuns=state.runs??{};
 }catch(e){siteError=String(e)}
}else siteError="Worker state credentials missing";
const siteRunDates=Object.fromEntries(Object.entries(siteRuns).map(([k,v])=>[k,formatDate(v)]));
console.log("SITE_RUN_STATE "+JSON.stringify({checked_utc:date.toISOString(),runs:siteRunDates,error:siteError}));

mkdirSync("monitoring-results",{recursive:true});
writeFileSync("monitoring-results/latest.json",JSON.stringify({checked_utc:date.toISOString(),records,site_run_dates:siteRunDates,site_error:siteError},null,2)+"\n");
const cols=["first_seen_utc","model","meta_id","status","run_utc","published_utc","error"];
const quote=x=>'"'+String(x??"").replaceAll('"','""')+'"';
writeFileSync("monitoring-results/sample.csv",[cols.join(","),...records.map(r=>cols.map(c=>quote(r[c])).join(","))].join("\n")+"\n");
for(const r of records) console.log("MODEL_TIMING "+JSON.stringify(r));
const siteCols=["checked_utc","model","stored_run_utc"];
const siteRows=Object.entries(siteRunDates).map(([model,stored_run_utc])=>({checked_utc:date.toISOString(),model,stored_run_utc}));
writeFileSync("monitoring-results/site-runs.csv",[siteCols.join(","),...siteRows.map(r=>siteCols.map(c=>quote(r[c])).join(","))].join("\n")+"\n");
const table=["### Model availability sample "+date.toISOString(),"","| Model | Latest run UTC | Provider availability UTC | HTTP |","|---|---|---|---|",...records.map(r=>`| ${r.model} | ${r.run_utc??"?"} | ${r.published_utc??"?"} | ${r.status??"ERR"} |`),"","These are Open-Meteo metadata availability timestamps, not verified per-variable Single Runs responses.","","### Runs currently stored on Wind2Plane",...Object.entries(siteRunDates).map(([k,v])=>"- "+k+": "+v),...(siteError?["Site state error: "+siteError]:[])].join("\n");
if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,table+"\n");
