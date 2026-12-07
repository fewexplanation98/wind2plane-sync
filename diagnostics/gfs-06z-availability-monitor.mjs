// Temporary read-only availability monitor for GFS 06Z on 7 Dec 2026.
// Stop probing after 2026-12-07 21:00Z (22:00 Amsterdam).
const now = new Date();
const until = Date.parse("2026-12-07T21:00:00Z");
if (now.getTime() >= until) {
 console.log("Monitor expired: no Open-Meteo calls performed.");
 process.exit(0);
}
const cycle="2026-12-07T06:00";
const point={latitude:"52.275",longitude:"4.79",timezone:"GMT",forecast_days:"1",wind_speed_unit:"kn",run:cycle};
const tests=[
 {model:"ncep_gfs013",variable:"wind_speed_10m"},
 {model:"ncep_gfs025",variable:"wind_gusts_10m"}
];
const results=[];
for (const test of tests) {
 const p=new URLSearchParams({...point,models:test.model,hourly:test.variable});
 try {
  const r=await fetch("https://single-runs-api.open-meteo.com/v1/forecast?"+p,{signal:AbortSignal.timeout(18000)});
  const body=await r.json().catch(()=>({reason:"Non-JSON response"}));
  const hourly=Array.isArray(body)?body[0]?.hourly:body?.hourly;
  const values=hourly?.[test.variable];
  const present=r.ok && Array.isArray(values) && values.some(v=>Number.isFinite(v));
  results.push({model:test.model,http:r.status,available:present,reason:body?.reason??null,
   hours:values?.filter(v=>Number.isFinite(v)).length??0});
 } catch(e){results.push({model:test.model,error:String(e),available:false});}
}
console.log("CHECK_UTC",now.toISOString(),"RUN_UTC",cycle+"Z");
for(const r of results) console.log("RESULT",JSON.stringify(r));
const available=results.every(r=>r.available);
console.log("BOTH_AVAILABLE",available);
const fs=await import("node:fs/promises");
const summary=[
 "## GFS 06Z availability · "+now.toISOString(),
 "",
 "| Model | HTTP | Available | Valid hours | Reason |",
 "|---|---:|---|---:|---|",
 ...results.map(r=>`| ${r.model} | ${r.http??"-"} | ${r.available?"YES":"NO"} | ${r.hours??0} | ${(r.reason??r.error??"").replaceAll("|","/")} |`),
 "",
 "**Both grids available:** "+(available?"YES":"NO"),
 "No production forecast data changed.",
].join("\n");
if(process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,summary+"\n");
