// Standalone read-only GFS API availability probe. Never ingests or modifies site data.
const base = {
 latitude: "52.275", longitude: "4.79", timezone: "GMT",
 wind_speed_unit: "kn", forecast_days: "2",
 hourly: "wind_speed_10m,wind_direction_10m,wind_gusts_10m"
};
const current = new Date();
const runDate = new Date(Date.UTC(current.getUTCFullYear(),current.getUTCMonth(),current.getUTCDate(),6));
const run = runDate.toISOString().slice(0,16);
const tests = [
 ["forecast-gfs_global","https://api.open-meteo.com/v1/forecast",{...base,models:"gfs_global"}],
 ["single-gfs_global","https://single-runs-api.open-meteo.com/v1/forecast",{...base,models:"gfs_global",run}],
 ["single-ncep_gfs013","https://single-runs-api.open-meteo.com/v1/forecast",{...base,models:"ncep_gfs013",run}],
 ["single-ncep_gfs025","https://single-runs-api.open-meteo.com/v1/forecast",{...base,models:"ncep_gfs025",run}],
 ["forecast-ncep_gfs013","https://api.open-meteo.com/v1/forecast",{...base,models:"ncep_gfs013"}],
 ["forecast-ncep_gfs025","https://api.open-meteo.com/v1/forecast",{...base,models:"ncep_gfs025"}],
];
console.log("Timestamp UTC:",current.toISOString(),"exact run:",run,"point: Aalsmeer 52.275,4.79");
for(const [name,endpoint,params] of tests){
 const url=endpoint+"?"+new URLSearchParams(params);
 try {
  const started=Date.now();
  const response=await fetch(url,{signal:AbortSignal.timeout(20000),headers:{"User-Agent":"Wind2Plane-GFS-Diagnostic/1.0"}});
  const body=await response.text();
  let data;
  try {data=JSON.parse(body)}catch{data={raw:body.slice(0,1000)}}
  const hours=data?.hourly || (Array.isArray(data)?data[0]?.hourly:null);
  const vars=["wind_speed_10m","wind_direction_10m","wind_gusts_10m"];
  const fields=Object.fromEntries(vars.map(k=>[k,{
   count:Array.isArray(hours?.[k])?hours[k].filter(v=>typeof v==="number").length:0,
   firstNonNull:hours?.[k]?.find(v=>v!==null)??null,
   firstSix:hours?.[k]?.slice(0,6)??null
  }]));
  console.log(JSON.stringify({name,status:response.status,elapsedMs:Date.now()-started,
   reason:data?.reason??data?.error??null,server:response.headers.get("server"),
   rateLimit:response.headers.get("x-ratelimit-remaining"),
   generationtime_ms:data?.generationtime_ms??null,
   utc_offset_seconds:data?.utc_offset_seconds??null,
   times:hours?.time?.slice(0,3)??null,fields,
   errorBody:response.ok?null:body.slice(0,1400)}));
 } catch(e){console.log(JSON.stringify({name,error:String(e)}))}
}
