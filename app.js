// Self-learning ensemble: bias + weighting; weekend-only; mobile-first
const LAT = 52.8852, LON = 5.3589, TZ = "Europe/Berlin";
const START_DATE = "2025-08-30"; // Sat
const END_DATE   = "2025-08-31"; // Sun
const MODELS = [
  {id:"knmi_harmonie_arome_netherlands", name:"HARMONIE"},
  {id:"icon_d2", name:"ICON-D2"},
  {id:"icon_eu", name:"ICON-EU"},
  {id:"ecmwf_ifs025", name:"ECMWF IFS 0.25°"},
  {id:"gfs_global", name:"GFS Global"},
  {id:"knmi_seamless", name:"KNMI Seamless"},
  {id:"meteofrance_arpege_europe", name:"Météo-France ARPEGE Europe"}
];
const OM = "https://api.open-meteo.com/v1/forecast";
const HOURLY = "wind_speed_10m,wind_direction_10m,wind_gusts_10m,cloudcover,precipitation";

const $ = sel => document.querySelector(sel);
const toHH = ts => Number(ts.slice(11,13));
const hhmm = ts => ts.slice(11,16);
const clamp01 = x => Math.max(0, Math.min(1, x));
const mean = a => { const f=a.filter(Number.isFinite); return f.length? f.reduce((s,x)=>s+x,0)/f.length : NaN; };
const stdev = a => { const f=a.filter(Number.isFinite); if(!f.length) return NaN; const m=mean(f); return Math.sqrt(mean(f.map(x=>(x-m)**2))); };

function starHTML(score01){
  const n = Math.round(clamp01(score01)*5);
  return Array.from({length:5},(_,i)=>`<span class="star ${i<n?'on':'off'}">★</span>`).join("");
}
function dirName(deg){
  const d=["N","NNO","NO","ONO","O","OZO","ZO","ZZO","Z","ZZW","ZW","WZW","W","WNW","NW","NNW"];
  return d[Math.round(((deg%360)+360)%360/22.5)%16];
}
function shoreType(deg){
  if(deg>=225 && deg<315) return "aanlandig";
  if(deg>=45 && deg<135) return "aflandig";
  return "sideshore";
}
function vecAvgDir(degs){
  const rad = degs.filter(Number.isFinite).map(d=>d*Math.PI/180);
  if(!rad.length) return NaN;
  const x = rad.reduce((s,r)=>s+Math.cos(r),0);
  const y = rad.reduce((s,r)=>s+Math.sin(r),0);
  const ang = Math.atan2(y,x)*180/Math.PI;
  return (ang+360)%360;
}
function pickWeatherEmoji(avgCloud, avgPrec){
  if(avgPrec>0.2) return "🌧️";
  if(avgCloud>75) return "☁️";
  if(avgCloud>35) return "⛅";
  return "☀️";
}

// caching (sessionStorage 15 min)
const CACHE_KEY = "wsa_stavoren_weighted_3031_liveonly";
const TTL_MS = 15*60*1000;
function loadCache(){
  try{
    const raw = sessionStorage.getItem(CACHE_KEY);
    if(!raw) return null;
    const {t,data} = JSON.parse(raw);
    if(Date.now()-t>TTL_MS) return null;
    return data;
  }catch{ return null; }
}
function saveCache(data){
  try{ sessionStorage.setItem(CACHE_KEY, JSON.stringify({t:Date.now(), data})); }catch{}
}

async function fetchJSON(url){
  const res = await fetch(url, {cache:"no-store"});
  if(!res.ok) throw new Error("HTTP "+res.status);
  return await res.json();
}

function urlFor(params){
  const u = new URL(OM);
  Object.entries(params).forEach(([k,v])=> u.searchParams.set(k, String(v)));
  return u.toString();
}

// Weekend per-model
async function fetchWeekendModel(id){
  const url = urlFor({
    latitude: LAT, longitude: LON, timezone: TZ, wind_speed_unit:"kn",
    hourly: HOURLY, models: id, start_date: START_DATE, end_date: END_DATE
  });
  const j = await fetchJSON(url);
  const H = j.hourly||{}; const t=H.time||[];
  const idx = t.map((x,i)=> (x.startsWith(START_DATE)||x.startsWith(END_DATE))? i : -1).filter(i=>i>=0);
  if(!idx.length) return null;
  const pick = k => idx.map(i=> H[k]?.[i] ?? NaN);
  return { id, time: idx.map(i=> t[i]), w: pick("wind_speed_10m"), g: pick("wind_gusts_10m"), d: pick("wind_direction_10m"), c: pick("cloudcover"), p: pick("precipitation") };
}

// History: Best-Match
async function fetchHistoryBestMatch(days=3){
  const url = urlFor({
    latitude: LAT, longitude: LON, timezone: TZ, wind_speed_unit:"kn",
    hourly: HOURLY, past_days: days, forecast_days: 1
  });
  const j = await fetchJSON(url);
  const H = j.hourly||{};
  return { time: H.time||[], w: H.wind_speed_10m||[], g: H.wind_gusts_10m||[], d: H.wind_direction_10m||[] };
}
// History per model
async function fetchHistoryModel(id, days=3){
  const url = urlFor({
    latitude: LAT, longitude: LON, timezone: TZ, wind_speed_unit:"kn",
    hourly: HOURLY, models: id, past_days: days, forecast_days: 1
  });
  const j = await fetchJSON(url);
  const H = j.hourly||{};
  return { id, time: H.time||[], w: H.wind_speed_10m||[], g: H.wind_gusts_10m||[], d: H.wind_direction_10m||[] };
}

function alignAndErrors(mod, ref){
  const now = Date.now();
  const twoDaysMs = 48*3600*1000;
  const mapRef = new Map(ref.time.map((t,i)=> [t, i]));
  const err = [];
  for(let i=0;i<mod.time.length;i++){
    const t = mod.time[i];
    const hh = Number(t.slice(11,13));
    if(hh<7 || hh>20) continue;
    const ts = new Date(t).getTime();
    if(!isFinite(ts) || now - ts > twoDaysMs) continue;
    const j = mapRef.get(t);
    if(j==null) continue;
    const wM = mod.w[i], wR = ref.w[j];
    if(Number.isFinite(wM) && Number.isFinite(wR)){
      err.push(wM - wR);
    }
  }
  return err;
}

function computeBiasAndRMSE(mod, ref){
  const err = alignAndErrors(mod, ref);
  if(err.length<6){ return { bias: 0, rmse: 3.5 }; }
  const m = err.reduce((s,x)=>s+x,0)/err.length;
  const bias = Math.max(-3, Math.min(3, m));
  const rmse = Math.sqrt(err.map(e=> (e-bias)**2).reduce((s,x)=>s+x,0)/err.length);
  return { bias, rmse };
}

function priorWeight(modelId, leadH){
  if(modelId==="knmi_harmonie_arome_netherlands"){
    if(leadH<=36) return 0.35; if(leadH<=48) return 0.20; return 0.05;
  }
  if(modelId==="icon_d2"){
    if(leadH<=30) return 0.30; if(leadH<=45) return 0.18; return 0.05;
  }
  if(modelId==="knmi_seamless"){
    if(leadH<=60) return 0.18; return 0.12;
  }
  if(modelId==="ecmwf_ifs025"){
    if(leadH<=96) return 0.22; return 0.18;
  }
  if(modelId==="icon_eu"){
    if(leadH<=96) return 0.20; return 0.18;
  }
  if(modelId==="meteofrance_arpege_europe"){
    if(leadH<=96) return 0.15; return 0.12;
  }
  if(modelId==="gfs_global"){
    return 0.10;
  }
  return 0.12;
}

function weightedMean(values, weights){
  const v=[], w=[];
  for(let i=0;i<values.length;i++){
    const val = values[i], ww = weights[i];
    if(Number.isFinite(val) && Number.isFinite(ww) && ww>0){ v.push(val); w.push(ww); }
  }
  if(!v.length) return NaN;
  const sumW = w.reduce((s,x)=>s+x,0);
  return v.reduce((s,x,idx)=> s + x*w[idx], 0) / sumW;
}
function weightedStdev(values, weights){
  const v=[], w=[];
  for(let i=0;i<values.length;i++){
    const val = values[i], ww = weights[i];
    if(Number.isFinite(val) && Number.isFinite(ww) && ww>0){ v.push(val); w.push(ww); }
  }
  if(!v.length) return NaN;
  const sumW = w.reduce((s,x)=>s+x,0);
  const meanW = v.reduce((s,x,idx)=> s + x*w[idx], 0) / sumW;
  const varW = v.reduce((s,x,idx)=> s + w[idx]*(x-meanW)**2, 0) / sumW;
  return Math.sqrt(varW);
}

function best3hWindow(rows){
  const day = rows.filter(r=> r.h>=7 && r.h<=20);
  if(day.length<3) return null;
  let best=null;
  for(let i=0;i<=day.length-3;i++){
    const seg = day.slice(i,i+3);
    const wAvg = mean(seg.map(r=>r.w));
    const gAvg = mean(seg.map(r=>r.g));
    const score = wAvg - 0.5*Math.max(0, gAvg - wAvg);
    if(!best || score>best.score) best = {start:seg[0], end:seg[2], w:wAvg, g:gAvg, score};
  }
  return best;
}

function reliabilityFromSigma(sig){ return Math.max(0, Math.min(1, 1 - sig/8)); }

async function main(){
  document.getElementById("refresh").addEventListener("click", ()=>{
    sessionStorage.removeItem(CACHE_KEY); location.reload();
  });

  const cached = (()=>{ try{ const raw=sessionStorage.getItem(CACHE_KEY); if(!raw) return null; const {t,data}=JSON.parse(raw); if(Date.now()-t>15*60*1000) return null; return data; }catch{return null;} })();
  if(cached){ renderAll(cached); lazyWindy(); return; }

  let refHist;
  try{ refHist = await fetchHistoryBestMatch(3); } catch{ refHist = null; }

  const modelsWeekend = [];
  const histStats = {};
  for(const m of MODELS){
    try{
      const [wk, hm] = await Promise.all([fetchWeekendModel(m.id), refHist ? fetchHistoryModel(m.id,3) : Promise.resolve(null)]);
      if(wk && wk.time.length){ wk.name = m.name; modelsWeekend.push(wk); }
      if(hm && refHist){
        const {bias, rmse} = computeBiasAndRMSE(hm, refHist);
        histStats[m.id] = {bias, rmse};
      }else{
        histStats[m.id] = {bias:0, rmse:3.5};
      }
    }catch(e){
      histStats[m.id] = histStats[m.id] || {bias:0, rmse:3.5};
    }
  }

  const timeSet = new Set();
  modelsWeekend.forEach(m=> m.time.forEach(t=> timeSet.add(t)));
  const times = Array.from(timeSet).sort();
  const now = Date.now();
  const ens = times.map(t=>{
    const per = modelsWeekend.map(m=>{
      const i = m.time.indexOf(t);
      if(i<0) return null;
      const bias = histStats[m.id]?.bias ?? 0;
      const wCorr = Number.isFinite(m.w[i])? m.w[i] - bias : NaN;
      const gCorr = Number.isFinite(m.g[i])? m.g[i] - bias : NaN;
      const d = m.d[i];
      const leadH = Math.max(0, (new Date(t).getTime() - now)/3600000);
      const rmse = histStats[m.id]?.rmse ?? 3.5;
      const w_skill = 1 / (rmse*rmse + 0.5);
      const w_prior = priorWeight(m.id, leadH);
      const w = (1-0.2)*w_skill + 0.2*w_prior;
      return {id:m.id, name:m.name, wCorr, gCorr, d, w};
    }).filter(x=> x!==null);
    const sumW = per.reduce((s,x)=> s + (Number.isFinite(x.w)? x.w:0), 0);
    const norm = per.map(x=> {
      const ww = (Number.isFinite(x.w)? x.w : 0);
      return sumW>0 ? ww/sumW : 0;
    });
    const windVals = per.map(x=> x.wCorr);
    const gustVals = per.map(x=> x.gCorr);
    const dirVals  = per.map(x=> x.d);
    const wMean = weightedMean(windVals, norm);
    const gMean = weightedMean(gustVals, norm);
    const sigma = weightedStdev(windVals, norm);
    const dMean = vecAvgDir(dirVals);
    return { t, h: Number(t.slice(11,13)), w:wMean, g:gMean, d:dMean, sigma };
  });
  const usedModels = modelsWeekend.map(m=> ({id:m.id, name:m.name}));
  const payload = { ens, usedModels };
  saveCache(payload);
  renderAll(payload);
  lazyWindy();
}

function renderAll(data){
  listModels(data.usedModels);
  renderDay("sat", data.ens, START_DATE);
  renderDay("sun", data.ens, END_DATE);
}

function listModels(models){
  const tbody = document.getElementById("models-used");
  tbody.innerHTML = "";
  models.forEach(m=>{
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${m.name}</td><td>${m.id}</td>`;
    tbody.appendChild(tr);
  });
}

function reliabilityFromRows(rows){
  const sig = mean(rows.map(r=> r.sigma).filter(Number.isFinite)) || 0;
  return Math.max(0, Math.min(1, 1 - sig/8));
}

function renderDay(key, ens, dayStr){
  const rows = ens.filter(r=> r.t.startsWith(dayStr));
  if(!rows.length) return;
  const relRows = rows.filter(r=> r.h>=7 && r.h<=20);
  const rel = reliabilityFromRows(relRows);
  const pct = Math.round(rel*100);
  const relFill = document.getElementById(key==="sat"?"rel-sat":"rel-sun");
  const relPct  = document.getElementById(key==="sat"?"relpct-sat":"relpct-sun");
  const stars   = document.getElementById(key==="sat"?"stars-sat":"stars-sun");
  relFill.style.width = pct+"%";
  relPct.textContent = pct+"%";
  stars.innerHTML = starHTML(rel);

  // Keep emoji simple (cloud data not in weighted rows); default to ⛅
  const wxEl = document.getElementById(key==="sat"?"wx-sat":"wx-sun");
  wxEl.textContent = "⛅";

  const best = (function(){
    const day = rows.filter(r=> r.h>=7 && r.h<=20);
    if(day.length<3) return null;
    let best=null;
    for(let i=0;i<=day.length-3;i++){
      const seg = day.slice(i,i+3);
      const wAvg = mean(seg.map(r=>r.w));
      const gAvg = mean(seg.map(r=>r.g));
      const score = wAvg - 0.5*Math.max(0, gAvg - wAvg);
      if(!best || score>best.score) best = {start:seg[0], end:seg[2], w:wAvg, g:gAvg, score};
    }
    return best;
  })();

  if(best){
    const dir = dirName(best.start.d||0);
    const shore = shoreType(best.start.d||0);
    const adv = document.getElementById(key==="sat"?"advice-sat":"advice-sun");
    adv.textContent = `Beste 3 uur: ${best.start.t.slice(11,16)}–${best.end.t.slice(11,16)} · ${dir} (${shore}) · ${Math.round(best.w)} kn · vlagen ${Math.round(best.g)} kn`;
  }

  const want = new Set([7,9,11,13,15,17,19]);
  const tb = document.getElementById(key==="sat"?"table-sat":"table-sun");
  tb.innerHTML = "";
  rows.filter(r=> want.has(r.h)).forEach(r=>{
    const tr = document.createElement("tr");
    tr.innerHTML = `<td class="nowrap">${r.t.slice(11,16)}</td>
      <td>${dirName(r.d||0)}</td>
      <td>${Math.round(r.w||0)}</td>
      <td>${Math.round(r.g||0)}</td>`;
    tb.appendChild(tr);
  });
}

function lazyWindy(){
  const iframe = document.getElementById("windy");
  const src = iframe.getAttribute("data-src");
  const load = ()=> { if(!iframe.src){ iframe.src = src; } };
  if("IntersectionObserver" in window){
    const io = new IntersectionObserver((entries)=>{
      entries.forEach(e=>{ if(e.isIntersecting){ load(); io.disconnect(); } });
    }, {rootMargin:"200px"});
    io.observe(iframe);
  }else{
    setTimeout(load, 1000);
  }
}

document.addEventListener("DOMContentLoaded", main);
