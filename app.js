'use strict';
// Probe app v1. Decoded protocol (Flamingo "BBQ ProbeE"): service 0xFB00,
// FB02 notify: bytes 2-3 food, 4-5 ambient, uint16 little-endian, temp C = raw/10 - 40.

// ---------- Cuts ----------
// safety: 'poultry' = FSANZ 75C or NZ MPI time-at-temp holds; null = cook to preference.
const CUTS = [
  {id:'chk-whole', g:'Chicken', n:'Whole chicken', t:75, s:'poultry', p:'Thickest part of the thigh, not touching bone. Check the breast too.'},
  {id:'chk-thigh', g:'Chicken', n:'Thighs', t:75, s:'poultry', p:'Into the largest thigh from the side, tip in the centre, clear of bone.'},
  {id:'chk-drum', g:'Chicken', n:'Drumsticks', t:75, s:'poultry', p:'Largest drumstick, from the thick end, alongside but not touching the bone.'},
  {id:'chk-breast', g:'Chicken', n:'Breast', t:75, s:'poultry', p:'From the side into the thickest part, tip in the centre.'},
  {id:'chk-wing', g:'Chicken', n:'Wings', t:75, s:'poultry', p:'Largest wing, thickest part of the flat.'},
  {id:'chk-pieces', g:'Chicken', n:'Mixed pieces', t:75, s:'poultry', p:'The biggest piece on the tray, thickest part, clear of bone.'},
  {id:'lamb-cutlet', g:'Lamb', n:'Cutlets', t:63, s:null, d:true, p:'From the side into the eye of the largest cutlet, clear of bone.'},
  {id:'lamb-chop', g:'Lamb', n:'Chops', t:63, s:null, d:true, p:'From the side into the thickest part of the largest chop.'},
  {id:'lamb-leg', g:'Lamb', n:'Leg', t:63, s:null, d:true, p:'Centre of the thickest part, not touching bone.'},
  {id:'lamb-shoulder', g:'Lamb', n:'Shoulder (slow)', t:77, s:null, d:true, p:'Centre of the thickest part, not touching bone.'},
  {id:'beef-steak', g:'Beef', n:'Steak', t:63, s:null, d:true, p:'From the side into the centre of the thickest part.'},
  {id:'beef-roast', g:'Beef', n:'Roast', t:63, s:null, d:true, p:'Centre of the thickest part.'},
  {id:'pork-roast', g:'Pork', n:'Roast or belly', t:70, s:null, p:'Centre of the thickest part, not touching bone or in fat.'},
  {id:'pork-chop', g:'Pork', n:'Chops or steaks', t:70, s:null, p:'From the side into the thickest part.'},
  {id:'mince', g:'Other', n:'Mince, sausages, rissoles', t:75, s:'poultry', p:'Centre of the largest piece.'},
  {id:'fish', g:'Other', n:'Fish', t:70, s:null, p:'Thickest part of the fillet.'},
  {id:'custom', g:'Other', n:'Other', t:75, s:null, p:'Thickest part, not touching bone.'},
];
const DONENESS = [{n:'Rare',t:63},{n:'Medium',t:71},{n:'Well done',t:77}];
const cutById = id => CUTS.find(c => c.id === id) || CUTS[0];

// ---------- State ----------
const $ = id => document.getElementById(id);
const LS = {
  get(k, d){ try{ const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; }catch(e){ return d; } },
  set(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch(e){ console.warn(e); } }
};
let settings = Object.assign({calMeat:0, calOven:0, early:5, dangerHrs:4}, LS.get('gp_settings', {}));
let cooks = LS.get('gp_cooks', []);
let cook = LS.get('gp_current', null);   // active cook
let live = {meat:null, oven:null, raw:null, t:0};
let liveBuf = [];                         // recent samples even when no cook running
let device = null, demoTimer = null, wakeLock = null;
let fired = {};                           // alarms fired this cook
let reviewCook = null;

// ---------- Bluetooth ----------
const SVC = 0xfb00, CH_TEMP = 0xfb02;

async function connect(){
  if (!navigator.bluetooth){
    alert('This browser cannot use Bluetooth. Use Chrome on Android, and open the app from its https address.');
    return;
  }
  try{
    setConn(false, 'Searching...');
    device = await navigator.bluetooth.requestDevice({
      filters:[{namePrefix:'BBQ'}, {services:[SVC]}],
      optionalServices:[SVC, 0x180a]
    });
    device.addEventListener('gattserverdisconnected', onDisconnect);
    await attach();
  }catch(e){
    setConn(false, 'Not connected');
    if (e.name !== 'NotFoundError') alert('Could not connect: ' + e.message + '\n\nMake sure the old Grill Probe app is closed (the probe takes one phone at a time).');
  }
}

async function attach(){
  setConn(false, 'Connecting...');
  const server = await device.gatt.connect();
  const svc = await server.getPrimaryService(SVC);
  const ch = await svc.getCharacteristic(CH_TEMP);
  ch.addEventListener('characteristicvaluechanged', e => onPacket(e.target.value));
  await ch.startNotifications();
  setConn(true, 'Connected: ' + (device.name || 'probe'));
  fired.disc = false;
  keepAwake();
}

let reconnecting = false;
async function onDisconnect(){
  setConn(false, 'Connection lost, retrying...');
  if (reconnecting || !device) return;
  reconnecting = true;
  const lostAt = Date.now();
  for (let i = 0; i < 40 && device; i++){
    try{ await attach(); reconnecting = false; return; }catch(e){}
    if (cook && !fired.disc && Date.now() - lostAt > 60000){
      fired.disc = true; alarm('Probe disconnected. Check the phone is near the oven.');
    }
    await sleep(Math.min(3000 + i * 1000, 15000));
  }
  reconnecting = false;
  setConn(false, 'Disconnected. Tap Connect probe.');
}

function onPacket(dv){
  if (dv.byteLength < 6) return;
  const rf = dv.getUint16(2, true), ra = dv.getUint16(4, true);
  const bytes = [...new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength)].map(b => b.toString(16).padStart(2,'0').toUpperCase()).join('-');
  const meat = rf === 0xffff ? null : rf / 10 - 40 + Number(settings.calMeat || 0);
  const oven = ra === 0xffff ? null : ra / 10 - 40 + Number(settings.calOven || 0);
  onReading(meat, oven, bytes);
}

function onReading(meat, oven, rawStr){
  const now = Date.now();
  live = {meat, oven, raw:rawStr, t:now};
  const last = liveBuf[liveBuf.length - 1];
  if (!last || now - last.t >= 5000){
    liveBuf.push({t:now, m:meat, o:oven});
    if (liveBuf.length > 400) liveBuf.shift();
    if (cook){
      cook.samples.push({t:now, m:round1(meat), o:round1(oven)});
      if (cook.samples.length % 6 === 0) LS.set('gp_current', cook);
    }
  }
  render();
}

function setConn(on, text){ $('dot').classList.toggle('on', on); $('connText').textContent = text; }

async function keepAwake(){
  try{
    if ('wakeLock' in navigator && !wakeLock){
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => wakeLock = null);
    }
  }catch(e){}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (device || demoTimer)) keepAwake(); });

// ---------- Demo ----------
function startDemo(){
  stopDemo();
  let m = 4, o = 20, t0 = Date.now();
  setConn(true, 'Demo mode (simulated)');
  demoTimer = setInterval(() => {
    o += (125 - o) * 0.08 + (Math.random() - 0.5) * 2;
    m += (o - m) * 0.0009 * 6 + (Math.random() - 0.5) * 0.05;  // sped up
    // fake time passing faster: shift timestamps
    const fakeNow = t0 + (Date.now() - t0) * 30;
    live = {meat:m, oven:o, raw:'demo', t:fakeNow};
    const last = liveBuf[liveBuf.length - 1];
    if (!last || fakeNow - last.t >= 30000){
      liveBuf.push({t:fakeNow, m, o}); if (liveBuf.length > 400) liveBuf.shift();
      if (cook){ cook.samples.push({t:fakeNow, m:round1(m), o:round1(o)}); }
    }
    render(fakeNow);
  }, 1000);
  showTab('live');
}
function stopDemo(){ if (demoTimer){ clearInterval(demoTimer); demoTimer = null; } }

// ---------- Cook lifecycle ----------
function startCook(){
  const c = cutById($('selPreset').value);
  cook = {
    id: 'c' + Date.now(), start: live.t || Date.now(), cut: c.id, cutName: c.g + ': ' + c.n,
    target: num($('inTarget').value) ?? c.t, dial: num($('inDial').value), weight: num($('inWeight').value),
    eatAt: $('inEat').value || null, safetyMode: c.s, samples: [], dialChanges: []
  };
  if (cook.dial != null) cook.dialChanges.push({t:cook.start, dial:cook.dial});
  fired = {};
  LS.set('gp_current', cook);
  keepAwake(); askNotify(true);
  render();
}

function stopCook(){
  if (!cook) return;
  cook.end = live.t || Date.now();
  cook.pulledAt = round1(live.meat);
  cook.summary = summarise(cook);
  reviewCook = cook;
  cooks.unshift(cook); LS.set('gp_cooks', cooks);
  cook = null; LS.set('gp_current', null);
  openReview(reviewCook);
}

function metaChanged(){
  if (!cook) return;
  const d = num($('inDial').value);
  if (d != null && d !== cook.dial){ cook.dialChanges.push({t: live.t || Date.now(), dial:d}); cook.dial = d; }
  cook.weight = num($('inWeight').value); cook.eatAt = $('inEat').value || null;
  LS.set('gp_current', cook); render();
}
function targetChanged(){ if (cook){ cook.target = num($('inTarget').value); fired.target = fired.early = false; LS.set('gp_current', cook); } render(); }
function presetChanged(){
  const c = cutById($('selPreset').value);
  $('inTarget').value = c.t;
  renderDoneness(c);
  if (cook){ cook.cut = c.id; cook.cutName = c.g + ': ' + c.n; cook.target = c.t; cook.safetyMode = c.s; LS.set('gp_current', cook); }
  render();
}

function summarise(c){
  const s = c.samples.filter(x => x.m != null);
  const ov = c.samples.filter(x => x.o != null).map(x => x.o);
  const mins = (c.end - c.start) / 60000;
  return {
    minutes: Math.round(mins),
    maxMeat: s.length ? Math.max(...s.map(x => x.m)) : null,
    avgOven: ov.length ? Math.round(ov.reduce((a,b) => a + b, 0) / ov.length) : null,
    safety: safetyStatus(c).text
  };
}

// ---------- Analysis ----------
// Rate of rise and a Newton-cooling ETA: dT/dt = k (oven - meat).
function analyse(nowT){
  const src = cook ? cook.samples : liveBuf;
  const now = nowT || live.t;
  const win = src.filter(x => x.m != null && x.o != null && now - x.t <= 12 * 60000);
  if (win.length < 4 || (win[win.length - 1].t - win[0].t) < 3 * 60000) return null;
  // slope of meat vs time (C per min)
  const t0 = win[0].t, xs = win.map(x => (x.t - t0) / 60000), ys = win.map(x => x.m);
  const n = xs.length, mx = avg(xs), my = avg(ys);
  let sxy = 0, sxx = 0; for (let i = 0; i < n; i++){ sxy += (xs[i]-mx)*(ys[i]-my); sxx += (xs[i]-mx)**2; }
  const slope = sxx ? sxy / sxx : 0;
  const gap = avg(win.map(x => x.o - x.m));
  const k = gap > 1 ? slope / gap : null;
  return {slope, k, oven: avg(win.slice(-4).map(x => x.o)), meat: live.meat};
}

function etaMinutes(a, target){
  if (!a || a.meat == null || target == null) return null;
  if (a.meat >= target) return 0;
  if (a.k && a.k > 0 && a.oven > target + 0.5) return -Math.log((a.oven - target) / (a.oven - a.meat)) / a.k;
  if (a.slope > 0.02) return (target - a.meat) / a.slope;
  return Infinity;
}

// Oven air temperature needed to hit target in M minutes (same k).
function ovenNeeded(a, target, M){
  if (!a || !a.k || a.k <= 0 || M <= 0) return null;
  const e = Math.exp(-a.k * M);
  return (target - e * a.meat) / (1 - e);
}

function safetyStatus(c){
  if (!c || c.safetyMode !== 'poultry') return {mode:null};
  const s = c.samples.filter(x => x.m != null);
  let at65 = 0, at70 = 0, at75 = 0;
  for (let i = 1; i < s.length; i++){
    const dt = (s[i].t - s[i-1].t) / 60000; if (dt > 2) continue; // ignore gaps
    const m = Math.min(s[i].m, s[i-1].m);
    if (m >= 65) at65 += dt; if (m >= 70) at70 += dt; if (m >= 75) at75 += dt;
  }
  if (at75 >= 0.5) return {mode:'p', ok:true, text:'Safe: reached 75°C'};
  if (at70 >= 3) return {mode:'p', ok:true, text:'Safe: held 70°C for 3 min'};
  if (at65 >= 15) return {mode:'p', ok:true, text:'Safe: held 65°C for 15 min'};
  let prog = 'Not yet safe.';
  if (at70 > 0) prog = `Held 70°C for ${at70.toFixed(1)} of 3 min.`;
  else if (at65 > 0) prog = `Held 65°C for ${at65.toFixed(1)} of 15 min.`;
  return {mode:'p', ok:false, text:prog};
}

function dangerMinutes(c){
  if (!c) return 0;
  const s = c.samples.filter(x => x.m != null);
  let mins = 0;
  for (let i = 1; i < s.length; i++){
    const dt = (s[i].t - s[i-1].t) / 60000; if (dt > 5) continue;
    if (s[i].m > 5 && s[i].m < 60) mins += dt;
  }
  return mins;
}

// ---------- Learning from history ----------
function lastTimeFor(cutId){
  const same = cooks.filter(c => c.cut === cutId && c.summary);
  if (!same.length) return null;
  const rated = same.filter(c => c.review && c.review.overall);
  const best = rated.sort((a,b) => b.review.overall - a.review.overall)[0];
  const last = same[0];
  // minutes per kg from cooks with weight
  const perKg = same.filter(c => c.weight > 0 && c.summary.minutes > 0).map(c => c.summary.minutes / (c.weight / 1000));
  return {best, last, perKg: perKg.length ? median(perKg) : null, count: same.length};
}

// ---------- Alarms ----------
let audioCtx = null, beepTimer = null;
function beep(){
  try{
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = 880; o.connect(g); g.connect(audioCtx.destination);
    g.gain.setValueAtTime(0.4, audioCtx.currentTime); g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.5);
    o.start(); o.stop(audioCtx.currentTime + 0.5);
  }catch(e){}
}
function alarm(text){
  $('alarmText').textContent = text; $('alarm').classList.remove('hide');
  if (navigator.vibrate) navigator.vibrate([400,200,400,200,400]);
  clearInterval(beepTimer); beep(); beepTimer = setInterval(beep, 1200);
  notify(text);
}
function ackAlarm(){ $('alarm').classList.add('hide'); clearInterval(beepTimer); if (navigator.vibrate) navigator.vibrate(0); }
function testAlarm(){ alarm('Test alarm. This is what you will hear.'); }
async function askNotify(quiet){
  if (!('Notification' in window)) { if (!quiet) alert('Notifications are not available in this browser.'); return; }
  if (Notification.permission === 'default') await Notification.requestPermission();
  if (!quiet) alert('Notifications: ' + Notification.permission);
}
async function notify(text){
  try{
    if (Notification.permission !== 'granted') return;
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) reg.showNotification('Probe', {body:text, vibrate:[300,100,300], tag:'probe', renotify:true});
    else new Notification('Probe', {body:text});
  }catch(e){}
}

function checkAlarms(a){
  if (!cook || live.meat == null) return;
  const tgt = cook.target;
  if (tgt != null){
    if (!fired.early && live.meat >= tgt - settings.early && live.meat < tgt){ fired.early = true; alarm(`Nearly there: ${live.meat.toFixed(1)}°C, target ${tgt}°C`); }
    if (!fired.target && live.meat >= tgt){ fired.target = true; alarm(`Target reached: ${live.meat.toFixed(1)}°C`); }
  }
  const sf = safetyStatus(cook);
  if (sf.mode && sf.ok && !fired.safe && !fired.target){ fired.safe = true; alarm(sf.text + '. You can take it out.'); }
  if (!fired.danger && dangerMinutes(cook) > settings.dangerHrs * 60){ fired.danger = true; alarm(`The meat has spent over ${settings.dangerHrs} hours between 5 and 60°C. Consider turning the oven up.`); }
}

// ---------- Render ----------
function render(nowT){
  $('vMeat').textContent = live.meat == null ? '--' : live.meat.toFixed(1) + '°';
  $('vOven').textContent = live.oven == null ? '--' : Math.round(live.oven) + '°';
  $('btnStart').classList.toggle('hide', !!cook);
  $('btnStop').classList.toggle('hide', !cook);
  $('rawView').textContent = live.raw ? 'Last raw packet: ' + live.raw : '';

  const a = analyse(nowT);
  const tgt = cook ? cook.target : num($('inTarget').value);
  const eta = etaMinutes(a, tgt);
  const etaEl = $('eta');
  if (live.meat == null){ etaEl.className = 'msg info'; etaEl.textContent = 'Connect the probe to see progress.'; }
  else if (!a){ etaEl.className = 'msg info'; etaEl.textContent = 'Measuring how fast it is heating. Estimate in a few minutes.'; }
  else if (eta === 0){ etaEl.className = 'msg ok'; etaEl.textContent = `At target (${tgt}°C).`; }
  else if (eta === Infinity){ etaEl.className = 'msg warn'; etaEl.textContent = `Not rising fast enough to reach ${tgt}°C. Oven at the meat is ${Math.round(a.oven)}°C.`; }
  else {
    const at = new Date((nowT || Date.now()) + eta * 60000);
    etaEl.className = 'msg info';
    etaEl.textContent = `About ${fmtMin(eta)} to ${tgt}°C (ready around ${fmtTime(at)}). Rising ${a.slope.toFixed(2)}°C per minute.`;
  }

  // Oven advice vs eat time
  const adv = $('advice'); adv.innerHTML = '';
  const eatAt = cook ? cook.eatAt : $('inEat').value;
  if (a && eatAt && tgt != null && live.meat != null && live.meat < tgt){
    const nowD = new Date(nowT || Date.now());
    const [hh, mm] = eatAt.split(':').map(Number);
    const eatD = new Date(nowD); eatD.setHours(hh, mm, 0, 0);
    if (eatD < nowD) eatD.setDate(eatD.getDate() + 1);
    const restMin = 10;
    const M = (eatD - nowD) / 60000 - restMin;
    let cls = 'ok', txt;
    if (M <= 5){ cls = 'bad'; txt = 'Not enough time left to reach target before you eat. Push the meal back or cut the meat smaller.'; }
    else {
      let need = ovenNeeded(a, tgt, M);
      if (need != null) need = Math.max(need, tgt + 25); // never advise an oven so low the meat barely cooks
      if (need == null){ cls = 'warn'; txt = 'Still learning how this cook behaves.'; }
      else {
        const diff = need - a.oven;
        if (eta !== Infinity && Math.abs(eta - M) <= 10) txt = `On track for ${eatAt} (allowing ${restMin} min rest). Leave the oven as is.`;
        else if (diff > 0){ cls = 'warn'; txt = `Running late for ${eatAt}. Turn the oven up by about ${Math.min(Math.round(diff/5)*5, 60)}°C.` + (need > 230 ? ' Even that may not be enough.' : ''); }
        else { cls = 'info'; txt = `Ahead of schedule for ${eatAt}. You could turn the oven down by about ${Math.min(Math.round(-diff/5)*5, 60)}°C for a gentler cook.`; }
      }
    }
    adv.innerHTML = `<div class="msg ${cls}">${txt}</div>`;
  }

  const sf = safetyStatus(cook);
  $('safety').innerHTML = sf.mode ? `<div class="msg ${sf.ok ? 'ok' : 'warn'}">${sf.text}</div>` : '';
  const dm = dangerMinutes(cook);
  $('danger').innerHTML = cook && dm > 30 && live.meat < 60 ? `<div class="msg ${dm > settings.dangerHrs*60 ? 'bad' : 'warn'}">${fmtMin(dm)} so far between 5 and 60°C.</div>` : '';

  checkAlarms(a);
  drawChart(tgt);
}

function renderDoneness(c){
  // swap target via doneness buttons for red meat
  const host = $('lastTime');
  const lt = lastTimeFor(c.id);
  let h = `<div class="small" style="margin-top:8px">Probe placement: ${c.p}</div>`;
  if (c.d) h += `<div class="row" style="margin-top:8px">` + DONENESS.map(d => `<button class="small grow" onclick="setTarget(${d.t})">${d.n} ${d.t}°</button>`).join('') + `</div>`;
  if (lt){
    const w = num($('inWeight').value);
    if (lt.perKg && w) h += `<div class="msg info">From ${lt.count} past cook(s): about ${fmtMin(lt.perKg * w / 1000)} for ${w} g.</div>`;
    if (lt.best) h += `<div class="msg ok">Best so far (${lt.best.review.overall}/5, ${new Date(lt.best.start).toLocaleDateString('en-AU')}): oven dial ${lt.best.dial ?? '?'}°, out at ${lt.best.pulledAt ?? '?'}°C, ${lt.best.summary.minutes} min.${lt.best.review.notes ? ' Note: ' + esc(lt.best.review.notes) : ''}</div>`;
  }
  host.innerHTML = h;
}
function setTarget(t){ $('inTarget').value = t; targetChanged(); }

function drawChart(tgt){
  const cv = $('chart'), dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== W * dpr){ cv.width = W * dpr; cv.height = H * dpr; }
  const g = cv.getContext('2d'); g.setTransform(dpr,0,0,dpr,0,0); g.clearRect(0,0,W,H);
  const src = (cook ? cook.samples : liveBuf).filter(x => x.m != null || x.o != null);
  if (src.length < 2){ g.fillStyle = '#a8a29e'; g.font = '13px system-ui'; g.fillText('Waiting for readings', 10, 20); return; }
  const t0 = src[0].t, t1 = src[src.length - 1].t;
  const vals = src.flatMap(x => [x.m, x.o]).filter(v => v != null).concat(tgt || 0);
  const ymax = Math.ceil((Math.max(...vals) + 10) / 20) * 20, ymin = 0;
  const L = 30, R = 6, T = 6, B = 20;
  const X = t => L + (t - t0) / Math.max(t1 - t0, 1) * (W - L - R);
  const Y = v => T + (1 - (v - ymin) / (ymax - ymin)) * (H - T - B);
  g.strokeStyle = '#44403c'; g.fillStyle = '#a8a29e'; g.font = '11px system-ui'; g.lineWidth = 1;
  for (let v = 0; v <= ymax; v += ymax > 120 ? 50 : 20){ g.beginPath(); g.moveTo(L, Y(v)); g.lineTo(W - R, Y(v)); g.stroke(); g.fillText(v, 2, Y(v) + 4); }
  const mins = (t1 - t0) / 60000; g.fillText(fmtMin(mins), W - R - 40, H - 4); g.fillText('0', L, H - 4);
  if (tgt){ g.setLineDash([5,4]); g.strokeStyle = '#f97316'; g.beginPath(); g.moveTo(L, Y(tgt)); g.lineTo(W - R, Y(tgt)); g.stroke(); g.setLineDash([]); }
  const line = (key, col) => { g.strokeStyle = col; g.lineWidth = 2; g.beginPath(); let st = false; for (const p of src){ if (p[key] == null){ st = false; continue; } st ? g.lineTo(X(p.t), Y(p[key])) : g.moveTo(X(p.t), Y(p[key])); st = true; } g.stroke(); };
  line('o', '#60a5fa'); line('m', '#f97316');
}

// ---------- Review ----------
function openReview(c){
  reviewCook = c;
  const s = c.summary;
  $('revSummary').textContent = `${c.cutName}${c.weight ? ', ' + c.weight + ' g' : ''}. ${s.minutes} min, out at ${c.pulledAt ?? '?'}°C, oven averaged ${s.avgOven ?? '?'}°C at the meat (dial ${c.dial ?? '?'}). ${s.safety || ''}`;
  document.querySelectorAll('#tab-review .stars').forEach(el => {
    if (!el.children.length) for (let i = 1; i <= 5; i++){ const b = document.createElement('button'); b.dataset.v = i; b.textContent = i; el.appendChild(b); }
    [...el.children].forEach(b => { b.classList.remove('sel'); b.onclick = () => { [...el.children].forEach(x => x.classList.remove('sel')); b.classList.add('sel'); }; });
  });
  const r = c.review || {};
  for (const k of ['doneness','juicy','crust','overall']) if (r[k] != null) document.querySelector(`#tab-review .stars[data-k=${k}] [data-v="${r[k]}"]`)?.classList.add('sel');
  $('revRest').value = r.rest ?? ''; $('revNotes').value = r.notes ?? '';
  showTab('review');
}
function saveReview(){
  const r = {};
  document.querySelectorAll('#tab-review .stars').forEach(el => { const s = el.querySelector('.sel'); if (s) r[el.dataset.k] = isNaN(s.dataset.v) ? s.dataset.v : Number(s.dataset.v); });
  r.rest = num($('revRest').value); r.notes = $('revNotes').value.trim(); r.at = Date.now();
  reviewCook.review = r;
  const i = cooks.findIndex(x => x.id === reviewCook.id); if (i >= 0) cooks[i] = reviewCook;
  LS.set('gp_cooks', cooks);
  showTab('history');
}

// ---------- History ----------
function renderHistory(){
  const h = $('histList');
  if (!cooks.length){ h.innerHTML = '<div class="small">No cooks yet. Finished cooks and your reviews appear here.</div>'; return; }
  h.innerHTML = cooks.map((c, i) => {
    const r = c.review;
    return `<div class="hist"><div class="row"><div class="grow"><b>${esc(c.cutName)}</b>${c.weight ? ' · ' + c.weight + ' g' : ''}<div class="small">${new Date(c.start).toLocaleString('en-AU', {dateStyle:'medium', timeStyle:'short'})} · ${c.summary?.minutes ?? '?'} min · dial ${c.dial ?? '?'}° · out at ${c.pulledAt ?? '?'}°C</div>
      <div class="small">${r ? `Overall ${r.overall ?? '-'}/5 · ${r.doneness ?? ''}${r.notes ? ' · ' + esc(r.notes) : ''}` : 'Not reviewed yet'}</div></div>
      <button class="small" onclick="openReview(cooks[${i}])">${r ? 'Edit' : 'Review'}</button></div></div>`;
  }).join('');
}
function exportData(){
  const blob = new Blob([JSON.stringify({version:1, exported:new Date().toISOString(), cooks}, null, 1)], {type:'application/json'});
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'probe-cooks-' + new Date().toISOString().slice(0,10) + '.json'; a.click();
}
function importData(input){
  const f = input.files[0]; if (!f) return;
  f.text().then(t => {
    const d = JSON.parse(t); const incoming = d.cooks || [];
    const ids = new Set(cooks.map(c => c.id)); let added = 0;
    for (const c of incoming) if (!ids.has(c.id)){ cooks.push(c); added++; }
    cooks.sort((a,b) => b.start - a.start); LS.set('gp_cooks', cooks); renderHistory();
    alert(`Imported ${added} cook(s).`);
  }).catch(e => alert('Could not read that file: ' + e.message));
}

// ---------- Tabs / settings ----------
function showTab(t){
  for (const s of ['live','review','history','settings']) $('tab-' + s).classList.toggle('hide', s !== t);
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('act', b.dataset.tab === t));
  if (t === 'history') renderHistory();
  if (t === 'live') render();
  window.scrollTo(0,0);
}
function saveSettings(){
  settings.calMeat = num($('calMeat').value) || 0; settings.calOven = num($('calOven').value) || 0;
  settings.early = num($('setEarly').value) ?? 5; settings.dangerHrs = num($('setDanger').value) ?? 4;
  LS.set('gp_settings', settings);
}

// ---------- Utils ----------
function num(v){ if (v === '' || v == null) return null; const n = Number(v); return isNaN(n) ? null : n; }
function round1(v){ return v == null ? null : Math.round(v * 10) / 10; }
function avg(a){ return a.reduce((x,y) => x + y, 0) / a.length; }
function median(a){ const s = [...a].sort((x,y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m-1] + s[m]) / 2; }
function fmtMin(m){ m = Math.round(m); return m >= 60 ? `${Math.floor(m/60)} h ${m%60} min` : `${m} min`; }
function fmtTime(d){ return d.toLocaleTimeString('en-AU', {hour:'numeric', minute:'2-digit'}); }
function esc(s){ return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- Init ----------
(function init(){
  const sel = $('selPreset');
  let grp = null;
  for (const c of CUTS){
    if (c.g !== grp?.label){ grp = document.createElement('optgroup'); grp.label = c.g; sel.appendChild(grp); }
    const o = document.createElement('option'); o.value = c.id; o.textContent = c.n; grp.appendChild(o);
  }
  if (cook){
    sel.value = cook.cut; $('inTarget').value = cook.target ?? ''; $('inDial').value = cook.dial ?? '';
    $('inWeight').value = cook.weight ?? ''; $('inEat').value = cook.eatAt ?? '';
    liveBuf = cook.samples.slice(-400);
  } else { $('inTarget').value = CUTS[0].t; }
  renderDoneness(cutById(sel.value));
  $('inWeight').addEventListener('input', () => renderDoneness(cutById(sel.value)));
  $('calMeat').value = settings.calMeat; $('calOven').value = settings.calOven;
  $('setEarly').value = settings.early; $('setDanger').value = settings.dangerHrs;
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  render();
})();
