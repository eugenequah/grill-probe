'use strict';
// Probe v2. Protocol (Flamingo "BBQ ProbeE"): service 0xFB00, FB02 notifies;
// bytes 2-3 food, 4-5 ambient, uint16 LE, temp C = raw/10 - 40.

// ---------- Cuts ----------
// k: heating constant (per min) at reference weight w0 (g) in the Newton model dT/dt = k (oven - meat).
// Starting estimates only; corrected per cut from your own finished cooks.
// whole: scales k by weight^(-2/3). oven: [min, preferred, max] dial °C. rest: minutes.
const CUTS = [
  {id:'chk-whole', g:'Chicken', n:'Whole chicken', t:75, s:1, k:.0065, w0:1600, whole:1, oven:[120,190,220], rest:15, p:'Thickest part of the thigh, not touching bone. Check the breast too.'},
  {id:'chk-thigh', g:'Chicken', n:'Thighs', t:75, s:1, k:.0129, oven:[100,180,220], rest:5, p:'Largest thigh, in from the side, tip in the centre, clear of bone.'},
  {id:'chk-drum', g:'Chicken', n:'Drumsticks', t:75, s:1, k:.0129, oven:[100,190,220], rest:5, p:'Largest drumstick, from the thick end, beside but not touching the bone.'},
  {id:'chk-breast', g:'Chicken', n:'Breast', t:75, s:1, k:.0206, oven:[120,180,220], rest:5, p:'In from the side to the centre of the thickest part.'},
  {id:'chk-wing', g:'Chicken', n:'Wings', t:75, s:1, k:.0128, oven:[140,200,230], rest:0, p:'Largest wing, thickest part of the flat.'},
  {id:'chk-pieces', g:'Chicken', n:'Mixed pieces', t:75, s:1, k:.0129, oven:[100,180,220], rest:5, p:'Biggest piece on the tray, thickest part, clear of bone.'},
  {id:'lamb-cutlet', g:'Lamb', n:'Cutlets', t:63, red:1, k:.0299, oven:[160,200,230], rest:5, p:'In from the side to the eye of the largest cutlet, clear of bone.'},
  {id:'lamb-chop', g:'Lamb', n:'Chops', t:63, red:1, k:.0239, oven:[160,200,230], rest:5, p:'In from the side to the thickest part of the largest chop.'},
  {id:'lamb-leg', g:'Lamb', n:'Leg', t:63, red:1, k:.00454, w0:2000, whole:1, oven:[120,180,220], rest:15, p:'Centre of the thickest part, not touching bone.'},
  {id:'lamb-shoulder', g:'Lamb', n:'Shoulder', t:77, red:1, k:.0035, w0:2000, whole:1, oven:[120,160,200], rest:15, p:'Centre of the thickest part, not touching bone.'},
  {id:'beef-steak', g:'Beef', n:'Steak', t:63, red:1, k:.024, oven:[120,200,230], rest:5, p:'In from the side to the centre of the thickest part.'},
  {id:'beef-roast', g:'Beef', n:'Roast', t:63, red:1, k:.0068, w0:1500, whole:1, oven:[110,180,220], rest:15, p:'Centre of the thickest part.'},
  {id:'pork-roast', g:'Pork', n:'Roast or belly', t:70, k:.0052, w0:1500, whole:1, oven:[120,180,220], rest:15, p:'Centre of the thickest part, not in fat or touching bone.'},
  {id:'pork-chop', g:'Pork', n:'Chops or steaks', t:70, k:.0205, oven:[140,200,230], rest:5, p:'In from the side to the thickest part.'},
  {id:'mince', g:'Other', n:'Mince, sausages, rissoles', t:75, s:1, k:.0225, oven:[150,200,230], rest:0, p:'Centre of the largest piece.'},
  {id:'fish', g:'Other', n:'Fish', t:70, k:.0274, oven:[140,200,230], rest:0, p:'Thickest part of the fillet.'},
];
const DONE = [{n:'Rare',t:63},{n:'Medium',t:71},{n:'Well done',t:77}];
const cutById = id => CUTS.find(c => c.id === id) || CUTS[0];

// ---------- State ----------
const $ = id => document.getElementById(id);
const LS = {
  get(k, d){ try{ const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; }catch(e){ return d; } },
  set(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch(e){} }
};
let settings = Object.assign({calMeat:0, calOven:0, early:5, dangerHrs:4}, LS.get('gp_settings', {}));
let cooks = LS.get('gp_cooks', []);
let cook = LS.get('gp_current', null);
// v1 cooks used "Chicken: Whole chicken" style names and safetyMode; normalise
for (const c of [...cooks, cook].filter(Boolean)){ if (c.safety == null) c.safety = c.safetyMode === 'poultry'; }
let draft = Object.assign({cut:'chk-whole', target:75, weight:null, whenH:1, eatAt:null, choice:'main'}, LS.get('gp_draft', {}));
let live = {meat:null, oven:null, raw:null, t:0};
let liveBuf = [];
let device = null, demoTimer = null, wakeLock = null, fired = {}, reviewCook = null, page = 'cook', curPlan = null;

// ---------- Bluetooth ----------
const SVC = 0xfb00, CH_TEMP = 0xfb02;
async function connect(){
  if (device?.gatt?.connected) return;
  if (!navigator.bluetooth){ showAlarm('Bluetooth needs Chrome on an Android phone.', false); return; }
  try{
    setConn(false, 'Searching');
    device = await navigator.bluetooth.requestDevice({filters:[{namePrefix:'BBQ'}, {services:[SVC]}], optionalServices:[SVC]});
    device.addEventListener('gattserverdisconnected', onDisconnect);
    await attach();
  }catch(e){
    setConn(false, 'Connect probe');
    if (e.name !== 'NotFoundError') showAlarm('Could not connect. Close the old Grill Probe app, then try again.', false);
  }
}
async function attach(){
  setConn(false, 'Connecting');
  const svc = await (await device.gatt.connect()).getPrimaryService(SVC);
  const ch = await svc.getCharacteristic(CH_TEMP);
  ch.addEventListener('characteristicvaluechanged', e => onPacket(e.target.value));
  await ch.startNotifications();
  setConn(true, 'Probe connected'); fired.disc = false; keepAwake();
}
let reconnecting = false;
async function onDisconnect(){
  setConn(false, 'Reconnecting');
  if (reconnecting || !device) return;
  reconnecting = true; const lostAt = Date.now();
  for (let i = 0; i < 40 && device; i++){
    try{ await attach(); reconnecting = false; return; }catch(e){}
    if (cook && !fired.disc && Date.now() - lostAt > 60000){ fired.disc = true; alarm('Probe disconnected. Bring the phone closer to the oven.'); }
    await sleep(Math.min(3000 + i * 1000, 15000));
  }
  reconnecting = false; setConn(false, 'Connect probe');
}
function onPacket(dv){
  if (dv.byteLength < 6) return;
  const rf = dv.getUint16(2, true), ra = dv.getUint16(4, true);
  const raw = [...new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength)].map(b => b.toString(16).padStart(2,'0').toUpperCase()).join('-');
  onReading(rf === 0xffff ? null : rf / 10 - 40 + (+settings.calMeat || 0), ra === 0xffff ? null : ra / 10 - 40 + (+settings.calOven || 0), raw);
}
function onReading(meat, oven, raw, at){
  const now = at || Date.now();
  live = {meat, oven, raw, t:now};
  const last = liveBuf[liveBuf.length - 1];
  if (!last || now - last.t >= 5000){
    liveBuf.push({t:now, m:meat, o:oven}); if (liveBuf.length > 400) liveBuf.shift();
    if (cook){ cook.samples.push({t:now, m:r1(meat), o:r1(oven)}); if (cook.samples.length % 6 === 0) LS.set('gp_current', cook); }
  }
  render();
}
function setConn(on, text){ $('conn').classList.toggle('on', on); $('connText').textContent = text; }
async function keepAwake(){ try{ if ('wakeLock' in navigator && !wakeLock){ wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => wakeLock = null); } }catch(e){} }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (device || demoTimer)) keepAwake(); });

// ---------- Demo ----------
function startDemo(){
  if (demoTimer) clearInterval(demoTimer);
  let m = 4, o = 20; const t0 = Date.now();
  setConn(true, 'Pretend probe');
  demoTimer = setInterval(() => {
    const now = t0 + (Date.now() - t0) * 30;
    o += (175 - o) * 0.1 + (Math.random() - .5) * 2;
    m += (o - m) * 0.009 * 0.5 + (Math.random() - .5) * .05;
    onReading(m, o, 'demo', now);
  }, 1000);
  go('cook');
}

// ---------- Planner ----------
function minutesAt(k, T, start, target){ return T > target + 1 ? Math.log((T - start) / (T - target)) / k : Infinity; }
function kModel(cut, weight){ let k = cut.k; if (cut.whole && weight > 0) k *= Math.pow(weight / cut.w0, -2/3); return k; }
// Observed heating speed from finished cooks of this cut vs the starting estimate.
function learnFactor(cutId){
  const cut = cutById(cutId), rs = [];
  for (const c of cooks){
    if (c.cut !== cutId || !c.summary || !c.samples?.length) continue;
    const s = c.samples.filter(x => x.m != null && x.o != null);
    if (s.length < 10) continue;
    const start = s[0].m, end = c.pulledAt, ov = avg(s.map(x => x.o)), mins = (s[s.length-1].t - s[0].t) / 60000;
    if (!(ov > end + 2) || mins < 5 || end - start < 15) continue;
    rs.push(Math.log((ov - start) / (ov - end)) / mins / kModel(cut, c.weight));
  }
  return rs.length ? Math.min(3, Math.max(.33, median(rs))) : 1;
}
// Your oven dial vs the air temperature the probe measures at the meat.
function dialOffset(){
  const g = cooks.filter(c => c.dial && c.summary?.avgOven).map(c => c.summary.avgOven - c.dial);
  return g.length ? median(g) : 0;
}
function eatTime(){
  if (draft.whenH > 0){ const d = new Date(Date.now() + draft.whenH * 3600000); d.setSeconds(0,0); d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5); return d; }
  if (!draft.eatAt) return null;
  const [h, m] = draft.eatAt.split(':').map(Number), d = new Date(); d.setHours(h, m, 0, 0);
  if (d < Date.now()) d.setDate(d.getDate() + 1);
  return d;
}
function makePlan(){
  const cut = cutById(draft.cut), target = draft.target ?? cut.t;
  if (cut.whole && !draft.weight) return {need:'weight', cut};
  const eat = eatTime(); if (!eat) return {need:'time', cut};
  const lf = learnFactor(cut.id), k = kModel(cut, draft.weight) * lf, off = dialOffset();
  const start = live.meat != null && live.meat < 30 ? live.meat : 4;
  const avail = (eat - Date.now()) / 60000 - cut.rest - 5;
  const at = dial => minutesAt(k, dial + off, start, target);
  const [lo, pref, hi] = cut.oven;
  const opt = dial => { const m = at(dial); return {dial, mins:m, putIn:new Date(eat - (m + cut.rest) * 60000)}; };
  const p = {cut, target, eat, learned: lf !== 1, options: []};
  if (at(pref) <= avail){
    p.options.push(Object.assign(opt(pref), {label:'Classic', why:'Classic heat for colour and crisp skin.'}));
    for (let d = lo; d <= pref - 20; d += 10) if (at(d) <= avail){ p.options.push(Object.assign(opt(d), {label:'Low and slow', why:'Gentler heat for juicier meat. Turn the oven up for the last 15 minutes if you want crisp skin.'})); break; }
  } else {
    let d = pref; while (d < hi && at(d) > avail) d += 10;
    if (at(d) <= avail) p.options.push(Object.assign(opt(d), {label:'Hotter', why:'Hotter than usual to make your time.'}));
    else {
      const o = opt(hi), ready = new Date(Date.now() + (o.mins + 5 + cut.rest) * 60000);
      p.options.push(Object.assign(o, {label:'Fastest', late:true, why:`Too tight. At ${hi}°C it will be ready about ${fmtTime(ready)}.` + (cut.whole ? ' Cutting it into pieces or butterflying it would be much faster.' : '')}));
    }
  }
  return p;
}
function plan(){
  draft.weight = num($('inWeight').value);
  if (draft.whenH === 0) draft.eatAt = $('inEat').value || null;
  LS.set('gp_draft', draft);
  const p = curPlan = makePlan(), box = $('planBox');
  if (p.need === 'weight'){ box.innerHTML = '<div class="why">Add the weight so the timing fits this size.</div>'; return; }
  if (p.need === 'time'){ box.innerHTML = '<div class="why">Pick a time to eat.</div>'; return; }
  const i = draft.choice === 'alt' && p.options[1] ? 1 : 0, m = p.options[i], other = p.options[1 - i];
  p.pick = m;
  const now = m.putIn - Date.now() < 5 * 60000;
  box.innerHTML = `
    <div class="oven"><b>${m.dial}°C</b><span>${m.label} heat, ${p.target}°C inside</span></div>
    <div class="tl">
      <div class="c"><small>Oven in</small><b>${now ? 'Now' : fmtTime(m.putIn)}</b></div>
      <div class="c"><small>Cook</small><b>${fmtShort(m.mins)}</b></div>
      <div class="r"><small>Rest</small><b>${p.cut.rest ? p.cut.rest + ' min' : 'None'}</b></div>
      <div><small>Eat</small><b>${fmtTime(p.eat)}</b></div>
    </div>
    <div class="why" style="${m.late ? 'color:var(--warn)' : ''}">${m.why} ${p.learned ? 'Timing adjusted from your past cooks.' : 'First estimate: it learns from each cook.'}</div>
    ${other ? `<button class="alt" onclick="pick('${i ? 'main' : 'alt'}')">${other.label} instead: ${other.dial}°C, oven in ${fmtTime(other.putIn)}</button>` : ''}`;
}
function pick(c){ draft.choice = c; plan(); }
function cutChanged(){ const c = cutById($('selCut').value); draft.cut = c.id; draft.target = c.t; draft.choice = 'main'; renderDone(); plan(); }
function renderDone(){
  const c = cutById(draft.cut), seg = $('segDone');
  if (c.red){ seg.classList.remove('hide'); seg.innerHTML = DONE.map(d => `<button class="${draft.target === d.t ? 'on' : ''}" onclick="setDone(${d.t})">${d.n} ${d.t}°</button>`).join(''); }
  else { seg.classList.add('hide'); seg.innerHTML = ''; }
  $('place').textContent = 'Probe: ' + c.p;
  $('inWeight').placeholder = c.whole ? 'Weight g' : 'Total g';
}
function setDone(t){ draft.target = t; renderDone(); plan(); }

// ---------- Cook lifecycle ----------
function startCook(){
  const c = cutById(draft.cut), m = curPlan?.pick;
  cook = {id:'c' + Date.now(), start: live.t || Date.now(), cut:c.id, cutName:c.n, target:draft.target ?? c.t, weight:draft.weight,
    dial: m?.dial ?? null, eatAt: curPlan?.eat ? hhmm(curPlan.eat) : null, planMins: m ? Math.round(m.mins) : null, safety: !!c.s, samples: []};
  fired = {}; LS.set('gp_current', cook); keepAwake(); askNotify(true); go('cook');
}
function stopCook(){
  if (!cook) return;
  cook.end = live.t || Date.now(); cook.pulledAt = r1(live.meat); cook.summary = summarise(cook);
  cooks.unshift(cook); LS.set('gp_cooks', cooks); reviewCook = cook; cook = null; LS.set('gp_current', null);
  openReview(reviewCook);
}
function editTarget(){
  const n = num(prompt('Target temperature °C', cook.target));
  if (n != null){ cook.target = n; fired.target = fired.early = false; LS.set('gp_current', cook); render(); }
}
function summarise(c){
  const ov = c.samples.filter(x => x.o != null).map(x => x.o), ms = c.samples.filter(x => x.m != null).map(x => x.m);
  return {minutes: Math.round((c.end - c.start) / 60000), maxMeat: ms.length ? Math.max(...ms) : null,
    avgOven: ov.length ? Math.round(avg(ov)) : null, safety: safetyStatus(c).text || ''};
}

// ---------- Live analysis ----------
function analyse(){
  const src = cook ? cook.samples : liveBuf, now = live.t;
  const w = src.filter(x => x.m != null && x.o != null && now - x.t <= 12 * 60000);
  if (w.length < 4 || w[w.length-1].t - w[0].t < 3 * 60000) return null;
  const t0 = w[0].t, xs = w.map(x => (x.t - t0) / 60000), ys = w.map(x => x.m), mx = avg(xs), my = avg(ys);
  let sxy = 0, sxx = 0; xs.forEach((x, i) => { sxy += (x - mx) * (ys[i] - my); sxx += (x - mx) ** 2; });
  const slope = sxx ? sxy / sxx : 0, gap = avg(w.map(x => x.o - x.m));
  return {slope, k: gap > 1 ? slope / gap : null, oven: avg(w.slice(-4).map(x => x.o)), meat: live.meat};
}
function etaMin(a, tgt){
  if (!a || a.meat == null) return null;
  if (a.meat >= tgt) return 0;
  if (a.k > 0 && a.oven > tgt + .5) return Math.log((a.oven - a.meat) / (a.oven - tgt)) / a.k;
  return a.slope > .02 ? (tgt - a.meat) / a.slope : Infinity;
}
function safetyStatus(c){
  if (!c?.safety) return {};
  const s = c.samples.filter(x => x.m != null); let a65 = 0, a70 = 0, a75 = 0;
  for (let i = 1; i < s.length; i++){ const dt = (s[i].t - s[i-1].t) / 60000; if (dt > 2) continue; const m = Math.min(s[i].m, s[i-1].m);
    if (m >= 65) a65 += dt; if (m >= 70) a70 += dt; if (m >= 75) a75 += dt; }
  if (a75 >= .5) return {ok:1, text:'Safe to eat: reached 75°C.'};
  if (a70 >= 3) return {ok:1, text:'Safe to eat: held 70°C for 3 minutes.'};
  if (a65 >= 15) return {ok:1, text:'Safe to eat: held 65°C for 15 minutes.'};
  if (a70 > 0) return {ok:0, text:`Holding 70°C: ${a70.toFixed(1)} of 3 minutes.`};
  if (a65 > 0) return {ok:0, text:`Holding 65°C: ${a65.toFixed(0)} of 15 minutes.`};
  return {ok:0, text:'Not yet safe. Needs 75°C, or a hold at 65 to 70°C.'};
}
function dangerMin(c){
  if (!c) return 0; const s = c.samples.filter(x => x.m != null); let m = 0;
  for (let i = 1; i < s.length; i++){ const dt = (s[i].t - s[i-1].t) / 60000; if (dt <= 5 && s[i].m > 5 && s[i].m < 60) m += dt; }
  return m;
}

// ---------- Alarms ----------
let actx = null, beepT = null;
function beep(){ try{ actx = actx || new AudioContext(); const o = actx.createOscillator(), g = actx.createGain(); o.frequency.value = 880; o.connect(g); g.connect(actx.destination);
  g.gain.setValueAtTime(.4, actx.currentTime); g.gain.exponentialRampToValueAtTime(.001, actx.currentTime + .5); o.start(); o.stop(actx.currentTime + .5); }catch(e){} }
function showAlarm(text, loud){ $('alarmText').textContent = text; $('alarm').classList.remove('hide'); if (loud){ navigator.vibrate?.([400,200,400,200,400]); clearInterval(beepT); beep(); beepT = setInterval(beep, 1200); notify(text); } }
function alarm(text){ showAlarm(text, true); }
function ackAlarm(){ $('alarm').classList.add('hide'); clearInterval(beepT); navigator.vibrate?.(0); }
function testAlarm(){ alarm('This is the alarm you will hear.'); }
async function askNotify(quiet){ if (!('Notification' in window)) return; if (Notification.permission === 'default') await Notification.requestPermission(); if (!quiet) showAlarm('Notifications: ' + Notification.permission, false); }
async function notify(text){ try{ if (Notification.permission !== 'granted') return; const r = await navigator.serviceWorker?.getRegistration(); r ? r.showNotification('Probe', {body:text, tag:'probe', renotify:true, vibrate:[300,100,300]}) : new Notification('Probe', {body:text}); }catch(e){} }
function checkAlarms(){
  if (!cook || live.meat == null) return; const t = cook.target;
  if (!fired.early && live.meat >= t - settings.early && live.meat < t){ fired.early = 1; alarm(`Nearly there: ${live.meat.toFixed(0)}°C of ${t}°C`); }
  if (!fired.target && live.meat >= t){ fired.target = 1; alarm(`Ready: ${live.meat.toFixed(0)}°C. Take it out to rest.`); }
  const sf = safetyStatus(cook); if (sf.ok && !fired.safe && !fired.target){ fired.safe = 1; alarm(sf.text); }
  if (!fired.danger && dangerMin(cook) > settings.dangerHrs * 60){ fired.danger = 1; alarm(`Over ${settings.dangerHrs} hours between 5 and 60°C. Turn the oven up.`); }
}

// ---------- Render ----------
function line(id, cls, text){ const el = $(id); el.className = 'line ' + (cls || ''); el.classList.toggle('hide', !text); el.querySelector('span').textContent = text || ''; }
function render(){
  $('rawView').textContent = live.raw ? 'Last reading from the probe: ' + live.raw : '';
  if (!cook || page !== 'cook') return;
  const t = cook.target, m = live.meat;
  $('vMeat').textContent = m == null ? '--' : m.toFixed(1) + '°';
  $('vCut').textContent = cook.cutName;
  $('vOven').textContent = live.oven == null ? '--' : Math.round(live.oven) + '°';
  $('vTarget').textContent = t + '°';
  const s0 = cook.samples.find(x => x.m != null)?.m ?? 4, frac = m == null ? 0 : Math.max(0, Math.min(1, (m - s0) / Math.max(t - s0, 1)));
  $('arc').setAttribute('stroke-dasharray', `${(405 * frac).toFixed(1)} 540`);
  $('arc').setAttribute('stroke', frac >= 1 ? '#7bc47f' : '#ff8a3d');

  const a = analyse(), eta = etaMin(a, t);
  $('vReady').textContent = eta == null || eta === Infinity ? '--' : eta === 0 ? 'Now' : fmtTime(new Date(live.t + eta * 60000));
  if (m == null) line('lEta', '', 'Waiting for the probe.');
  else if (!a) line('lEta', '', 'Measuring how fast it heats. Estimate in a few minutes.');
  else if (eta === 0) line('lEta', 'ok', `At target. Take it out${cutById(cook.cut).rest ? ' and rest ' + cutById(cook.cut).rest + ' min' : ''}.`);
  else if (eta === Infinity) line('lEta', 'warn', `Not heating fast enough to reach ${t}°C.`);
  else line('lEta', '', `About ${fmtMin(eta)} to go, rising ${a.slope.toFixed(1)}°C a minute.`);

  let adv = null, cls = '';
  if (a && cook.eatAt && m < t){
    const [hh, mm] = cook.eatAt.split(':').map(Number), eat = new Date(live.t); eat.setHours(hh, mm, 0, 0);
    if (eat < live.t - 3600000) eat.setDate(eat.getDate() + 1);
    const M = (eat - live.t) / 60000 - cutById(cook.cut).rest;
    if (M <= 5){ cls = 'bad'; adv = `Behind for ${fmtTime(eat)}. Turn the oven right up or push the meal back.`; }
    else if (a.k > 0){
      const e = Math.exp(-a.k * M), need = Math.max((t - e * m) / (1 - e), t + 25), diff = need - a.oven;
      if (eta !== Infinity && Math.abs(eta - M) <= 10){ cls = 'ok'; adv = `On track for ${fmtTime(eat)}. Leave the oven as it is.`; }
      else if (diff > 0){ cls = 'warn'; adv = `Running late for ${fmtTime(eat)}. Turn the oven up about ${Math.min(Math.round(diff / 5) * 5, 60)}°C.`; }
      else adv = `Ahead of ${fmtTime(eat)}. You could turn the oven down about ${Math.min(Math.round(-diff / 5) * 5, 60)}°C.`;
    }
  }
  const dm = dangerMin(cook);
  if (!adv && dm > 60 && m < 60){ cls = dm > settings.dangerHrs * 60 ? 'bad' : 'warn'; adv = `${fmtMin(dm)} so far between 5 and 60°C.`; }
  line('lAdv', cls, adv);
  const sf = safetyStatus(cook); line('lSafe', sf.ok ? 'ok' : '', sf.text);
  checkAlarms(); drawChart(t);
}

function drawChart(tgt){
  const cv = $('chart'), dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  if (!W || !H) return;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)){ cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext('2d'); g.setTransform(dpr,0,0,dpr,0,0); g.clearRect(0,0,W,H);
  const src = (cook ? cook.samples : liveBuf).filter(x => x.m != null || x.o != null);
  if (src.length < 2) return;
  const t0 = src[0].t, t1 = src[src.length-1].t, vals = src.flatMap(x => [x.m, x.o]).filter(v => v != null).concat(tgt);
  const ymax = Math.ceil((Math.max(...vals) + 5) / 25) * 25, L = 4, R = 34, T = 6, B = 16;
  const X = t => L + (t - t0) / Math.max(t1 - t0, 1) * (W - L - R), Y = v => T + (1 - v / ymax) * (H - T - B);
  g.font = '11px Barlow, system-ui'; g.fillStyle = '#8ea3b3'; g.strokeStyle = '#2c4558'; g.lineWidth = 1;
  const step = ymax > 150 ? 50 : 25;
  for (let v = 0; v <= ymax; v += step){ g.beginPath(); g.moveTo(L, Y(v)); g.lineTo(W - R, Y(v)); g.stroke(); g.fillText(v + '°', W - R + 4, Y(v) + 4); }
  g.fillText(fmtMin((t1 - t0) / 60000), L, H - 2);
  g.setLineDash([4,4]); g.strokeStyle = '#ff8a3d'; g.beginPath(); g.moveTo(L, Y(tgt)); g.lineTo(W - R, Y(tgt)); g.stroke(); g.setLineDash([]);
  const draw = (k, col) => { g.strokeStyle = col; g.lineWidth = 2.2; g.beginPath(); let on = 0; for (const p of src){ if (p[k] == null){ on = 0; continue; } on ? g.lineTo(X(p.t), Y(p[k])) : g.moveTo(X(p.t), Y(p[k])); on = 1; } g.stroke(); };
  draw('o', '#8fb8d6'); draw('m', '#ff8a3d');
  g.fillStyle = '#8fb8d6'; g.fillText('oven', L + 2, T + 10); g.fillStyle = '#ff8a3d'; g.fillText('meat', L + 36, T + 10);
}

// ---------- Review ----------
function openReview(c){
  reviewCook = c; const s = c.summary || {};
  $('revSummary').textContent = `${c.cutName}${c.weight ? ', ' + c.weight + ' g' : ''}: ${fmtMin(s.minutes ?? 0)}, out at ${c.pulledAt ?? '?'}°C, oven averaged ${s.avgOven ?? '?'}°C at the meat${c.dial ? ' (dial ' + c.dial + ')' : ''}. ${s.safety || ''}`;
  document.querySelectorAll('#p-review .stars').forEach(el => {
    if (!el.children.length) for (let i = 1; i <= 5; i++) el.insertAdjacentHTML('beforeend', `<button data-v="${i}">${i}</button>`);
    [...el.children].forEach(b => { b.classList.remove('on'); b.onclick = () => { [...el.children].forEach(x => x.classList.remove('on')); b.classList.add('on'); }; });
  });
  const r = c.review || {};
  for (const k of ['doneness','juicy','crust','overall']) if (r[k] != null) document.querySelector(`#p-review .stars[data-k=${k}] [data-v="${r[k]}"]`)?.classList.add('on');
  $('revRest').value = r.rest ?? cutById(c.cut).rest; $('revNotes').value = r.notes ?? '';
  go('review');
}
function saveReview(){
  const r = {at:Date.now()};
  document.querySelectorAll('#p-review .stars').forEach(el => { const s = el.querySelector('.on'); if (s) r[el.dataset.k] = isNaN(s.dataset.v) ? s.dataset.v : +s.dataset.v; });
  r.rest = num($('revRest').value); r.notes = $('revNotes').value.trim();
  reviewCook.review = r; const i = cooks.findIndex(x => x.id === reviewCook.id); if (i >= 0) cooks[i] = reviewCook;
  LS.set('gp_cooks', cooks); go('history');
}

// ---------- History ----------
function renderHistory(){
  const h = $('histList');
  if (!cooks.length){ h.innerHTML = '<div class="note" style="padding:12px 0">Finished cooks and your reviews show up here. The planner uses them to time the next one.</div>'; return; }
  const best = {}; for (const c of cooks) if (c.review?.overall && (!best[c.cut] || c.review.overall > best[c.cut].review.overall)) best[c.cut] = c;
  h.innerHTML = cooks.map((c, i) => { const r = c.review;
    return `<div class="hist"><div class="m"><b>${esc(c.cutName)}</b>${c.weight ? ', ' + c.weight + ' g' : ''}${best[c.cut] === c ? ' <span style="color:var(--ember)">best so far</span>' : ''}
      <small>${new Date(c.start).toLocaleDateString('en-AU', {day:'numeric', month:'short'})}, ${fmtMin(c.summary?.minutes ?? 0)}, dial ${c.dial ?? '?'}°, out at ${c.pulledAt ?? '?'}°C</small>
      <small>${r ? `${r.overall ?? '-'}/5${r.doneness ? ', ' + (r.doneness === 'right' ? 'just right' : r.doneness) : ''}${r.notes ? '. ' + esc(r.notes) : ''}` : 'Not reviewed yet'}</small></div>
      <button class="ghost" onclick="openReview(cooks[${i}])">${r ? 'Edit' : 'Review'}</button></div>`; }).join('');
}
function exportData(){ const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify({version:2, cooks})], {type:'application/json'})); a.download = 'probe-cooks.json'; a.click(); }
function importData(inp){ const f = inp.files[0]; if (!f) return; f.text().then(t => { const ids = new Set(cooks.map(c => c.id)); let n = 0;
  for (const c of (JSON.parse(t).cooks || [])) if (!ids.has(c.id)){ cooks.push(c); n++; } cooks.sort((a,b) => b.start - a.start); LS.set('gp_cooks', cooks); renderHistory(); showAlarm(`Imported ${n} cooks.`, false); }).catch(() => showAlarm('That file could not be read.', false)); }

// ---------- Navigation / settings ----------
function go(p){
  page = p;
  const panel = p === 'cook' ? (cook ? 'live' : 'plan') : p;
  for (const id of ['plan','live','review','history','settings']) $('p-' + id).classList.toggle('hide', id !== panel);
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.p === (p === 'review' ? 'history' : p)));
  $('title').textContent = {plan:'Plan the cook', live:'Cooking', review:'How did it go?', history:'History', settings:'Settings'}[panel];
  if (panel === 'history') renderHistory();
  if (panel === 'plan') plan();
  if (panel === 'live') requestAnimationFrame(render);
}
function saveSettings(){ settings.calMeat = num($('calMeat').value) || 0; settings.calOven = num($('calOven').value) || 0; settings.early = num($('setEarly').value) ?? 5; settings.dangerHrs = num($('setDanger').value) ?? 4; LS.set('gp_settings', settings); }

// ---------- Utils ----------
function num(v){ if (v === '' || v == null) return null; const n = Number(v); return isNaN(n) ? null : n; }
function r1(v){ return v == null ? null : Math.round(v * 10) / 10; }
function avg(a){ return a.reduce((x, y) => x + y, 0) / a.length; }
function median(a){ const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m-1] + s[m]) / 2; }
function fmtMin(m){ m = Math.max(0, Math.round(m)); return m >= 60 ? (Math.floor(m/60) + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : '')) : m + ' min'; }
function fmtShort(m){ m = Math.max(0, Math.round(m)); return m >= 60 ? Math.floor(m/60) + 'h ' + String(m % 60).padStart(2,'0') + 'm' : m + ' min'; }
function fmtTime(d){ return d.toLocaleTimeString('en-AU', {hour:'numeric', minute:'2-digit'}).replace(/\s/g, '').toLowerCase(); }
function hhmm(d){ return String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0'); }
function esc(s){ return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- Init ----------
(function init(){
  const sel = $('selCut'); let grp = null;
  for (const c of CUTS){ if (c.g !== grp?.label){ grp = document.createElement('optgroup'); grp.label = c.g; sel.appendChild(grp); }
    grp.insertAdjacentHTML('beforeend', `<option value="${c.id}">${c.n}</option>`); }
  sel.value = draft.cut; $('inWeight').value = draft.weight ?? ''; $('inEat').value = draft.eatAt ?? '';
  document.querySelectorAll('#segWhen button').forEach(b => {
    b.classList.toggle('on', +b.dataset.h === draft.whenH);
    b.onclick = () => { draft.whenH = +b.dataset.h; draft.choice = 'main'; document.querySelectorAll('#segWhen button').forEach(x => x.classList.toggle('on', x === b));
      $('inEat').classList.toggle('hide', draft.whenH !== 0); if (draft.whenH === 0 && !$('inEat').value) $('inEat').value = hhmm(new Date(Date.now() + 3 * 3600000)); plan(); };
  });
  $('inEat').classList.toggle('hide', draft.whenH !== 0);
  $('calMeat').value = settings.calMeat; $('calOven').value = settings.calOven; $('setEarly').value = settings.early; $('setDanger').value = settings.dangerHrs;
  if (cook) liveBuf = cook.samples.slice(-400);
  renderDone();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  addEventListener('resize', () => cook && render());
  setInterval(() => { if (page === 'cook' && !cook) plan(); }, 60000);
  go('cook');
})();
