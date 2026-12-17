'use strict';
// Probe v2. Protocol (Flamingo "BBQ ProbeE"): service 0xFB00, FB02 notifies;
// bytes 2-3 food, 4-5 ambient, uint16 LE, temp C = raw/10 - 40.

// ---------- Cuts ----------
// k: heating constant (per min) at reference weight w0 (g) in the Newton model dT/dt = k (oven - meat).
// Starting estimates only; corrected per cut from your own finished cooks.
// whole: scales k by weight^(-2/3). oven: [min, preferred, max] dial °C. rest: minutes.
const CUTS = [
  {id:'chk-whole', m:['blast','blastslow','lowcrisp','classic'], g:'Chicken', n:'Whole chicken', t:75, s:1, k:.0065, w0:1600, whole:1, oven:[120,190,220], rest:15, p:'Thickest part of the thigh, not touching bone. Check the breast too.'},
  {id:'chk-thigh', m:['blast','lowcrisp','classic'], g:'Chicken', n:'Thighs', t:75, s:1, k:.0129, oven:[100,180,220], rest:5, p:'Largest thigh, in from the side, tip in the centre, clear of bone.'},
  {id:'chk-drum', m:['blast','lowcrisp','classic'], g:'Chicken', n:'Drumsticks', t:75, s:1, k:.0129, oven:[100,190,220], rest:5, p:'Largest drumstick, from the thick end, beside but not touching the bone.'},
  {id:'chk-breast', m:['blast','classic'], g:'Chicken', n:'Breast', t:75, s:1, k:.0206, oven:[120,180,220], rest:5, p:'In from the side to the centre of the thickest part.'},
  {id:'chk-wing', m:['blast','classic'], g:'Chicken', n:'Wings', t:75, s:1, k:.0128, oven:[140,200,230], rest:0, p:'Largest wing, thickest part of the flat.'},
  {id:'chk-pieces', m:['blast','lowcrisp','classic'], g:'Chicken', n:'Mixed pieces', t:75, s:1, k:.0129, oven:[100,180,220], rest:5, p:'Biggest piece on the tray, thickest part, clear of bone.'},
  {id:'lamb-cutlet', pan:1, m:['reverse','classic'], g:'Lamb', n:'Cutlets', t:63, red:1, k:.0299, oven:[160,200,230], rest:5, p:'In from the side to the eye of the largest cutlet, clear of bone.'},
  {id:'lamb-chop', pan:1, m:['reverse','classic'], g:'Lamb', n:'Chops', t:63, red:1, k:.0239, oven:[160,200,230], rest:5, p:'In from the side to the thickest part of the largest chop.'},
  {id:'lamb-leg', m:['reverse','classic'], g:'Lamb', n:'Leg', t:63, red:1, k:.00454, w0:2000, whole:1, oven:[120,180,220], rest:15, p:'Centre of the thickest part, not touching bone.'},
  {id:'lamb-shoulder', m:['slow','classic'], g:'Lamb', n:'Shoulder', t:77, red:1, k:.0035, w0:2000, whole:1, oven:[120,160,200], rest:15, p:'Centre of the thickest part, not touching bone.'},
  {id:'beef-steak', pan:1, m:['reverse','classic'], g:'Beef', n:'Steak', t:63, red:1, k:.024, oven:[120,200,230], rest:5, p:'In from the side to the centre of the thickest part.'},
  {id:'beef-roast', m:['reverse','classic'], g:'Beef', n:'Roast', t:63, red:1, k:.0068, w0:1500, whole:1, oven:[110,180,220], rest:15, p:'Centre of the thickest part.'},
  {id:'pork-roast', m:['crackling','classic'], g:'Pork', n:'Roast or belly', t:70, k:.0052, w0:1500, whole:1, oven:[120,180,220], rest:15, p:'Centre of the thickest part, not in fat or touching bone.'},
  {id:'pork-chop', m:['classic'], g:'Pork', n:'Chops or steaks', t:70, k:.0205, oven:[140,200,230], rest:5, p:'In from the side to the thickest part.'},
  {id:'mince', m:['classic'], g:'Other', n:'Mince, sausages, rissoles', t:75, s:1, k:.0225, oven:[150,200,230], rest:0, p:'Centre of the largest piece.'},
  {id:'fish', m:['classic'], g:'Other', n:'Fish', t:70, k:.0274, oven:[140,200,230], rest:0, p:'Thickest part of the fillet.'},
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
let draft = Object.assign({cut:'chk-whole', target:75, weight:null, whenH:1, eatAt:null, method:null, finish:null}, LS.get('gp_draft', {}));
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
  const cn = $('conn'); cn.classList.remove('tick'); void cn.offsetWidth; cn.classList.add('tick');
  live = {meat, oven, raw, t:now};
  if (cook?.coast && !cook.coast.done) trackCoast();
  const last = liveBuf[liveBuf.length - 1];
  if (!last || now - last.t >= 5000){
    liveBuf.push({t:now, m:meat, o:oven}); if (liveBuf.length > 400) liveBuf.shift();
    if (cook){ cook.samples.push({t:now, m:r1(meat), o:r1(oven)}); if (splitStale()) return render(); autoOut(); if (cook.samples.length % 6 === 0) LS.set('gp_current', cook); }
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
// ---------- Landing: finish on the target, not past it (v7) ----------
// Meat keeps rising after it comes out, or after the oven is switched off (carryover).
// So the last stage ends at a pull point: the target minus the rise this cut usually gets.
// finish 'out' = take it out to rest; 'off' = switch the oven off, keep the door shut and let it coast.
const FINISH = {off:'Oven off, door shut', out:'Take it out'};
const panFinish = (cut, methodId) => !!cut.pan && methodId === 'reverse';
const defaultFinish = cut => cut.g === 'Chicken' ? 'off' : 'out';
const pullOf = c => c.pull ?? c.target;
const finishOf = c => c.finish || 'out';
// Rise after pulling: learned from your finished cooks of this cut, else a starting estimate.
function carryFor(cutId, finish){
  const cut = cutById(cutId);
  const g = cooks.filter(c => c.cut === cutId && c.carry && c.carry.mode === finish && !c.carry.partial && c.carry.gain != null).map(c => c.carry.gain);
  if (g.length) return {gain: Math.round(Math.min(10, Math.max(0, median(g))) * 2) / 2, n: g.length};
  return {gain: (finish === 'off' ? 3 : 2) + (cut.whole ? 2 : 0), n: 0};
}
const landBand = c => cutById(c.cut).whole ? 12 : 8;   // °C below the pull point where the coach stops adding heat
// ---------- Methods: what you are trying to achieve, as oven stages ----------
// Each stage: dial, ends after min minutes or when the meat reaches a temp. flex stages are the ones the coach adjusts.
const BLAST = 230;   // the probe's oven sensor reads to about 275°C, so blasts stay well below
const METHODS = {
  blast: {n:'Blast then roast', goal:'Crisp skin and less time in the danger zone.', build:(c, t, d) => [
    {name:'Blast', dial:BLAST, min:c.whole ? 20 : 12, tip:'Preheat fully. Pat the skin dry, oil and salt it. Keep the door shut.'},
    {name:'Roast', dial:d ?? 170, meat:t, flex:1, range:[150, 200], tip:'Leave the door shut.'}]},
  blastslow: {n:'Blast then slow roast', goal:'Crisp start, then hours of gentle heat for tender, juicy meat.', build:(c, t, d) => [
    {name:'Blast', dial:BLAST, min:c.whole ? 20 : 12, tip:'Preheat fully. Pat the skin dry, oil and salt it. Keep the door shut.'},
    {name:'Slow roast', dial:d ?? 120, meat:t, flex:1, range:[110, 160], tip:'Leave the door shut. Low and steady does it.'}]},
  lowcrisp: {n:'Low and slow, crisp finish', goal:'The juiciest meat, with crisp skin at the end.', build:(c, t, d) => [
    {name:'Low roast', dial:d ?? 130, meat:t - 10, flex:1, range:[110, 160], tip:'Gentle heat keeps it juicy. Skin crisps at the end.'},
    {name:'Crisp', dial:220, meat:t, tip:'Watch the skin closely.'}]},
  reverse: {n:'Reverse sear', goal:'Evenly pink inside with a seared crust.', build:(c, t, d) => [
    {name:'Low oven', dial:d ?? 110, meat:t - (c.pan ? 7 : 6), flex:1, range:[100, 140], tip:c.pan ? 'Low and even. Get a heavy pan heating near the end.' : 'Low and even, for edge-to-edge colour.'},
    c.pan ? {name:'Sear', pan:1, min:4, endMeat:t - 1, tip:'Take it out and sear in a smoking-hot pan, 1 to 2 minutes a side. Then rest.'}
          : {name:'Sear', dial:BLAST, meat:t, tip:'Turn the oven right up to brown the outside.'}]},
  slow: {n:'Slow roast', goal:'Tender and hands-off.', build:(c, t, d) => [
    {name:'Slow roast', dial:d ?? 150, meat:t, flex:1, range:[120, 170], tip:'Cover loosely if it browns too fast.'}]},
  crackling: {n:'Crackling', goal:'Puffed crackling, moist meat.', build:(c, t, d) => [
    {name:'Blast', dial:BLAST, min:25, tip:'Score and dry the rind, then salt it well. Keep the door shut.'},
    {name:'Roast', dial:d ?? 170, meat:t, flex:1, range:[150, 200], tip:'Leave the door shut.'}]},
  classic: {n:'Classic roast', goal:'One setting, simple and even.', build:(c, t, d) => [
    {name:'Roast', dial:d ?? c.oven[1], meat:t, flex:1, range:[c.oven[0], c.oven[2]], tip:'Leave the door shut. The app watches the time.'}]},
};
const methodsFor = c => c.m || ['classic'];

// Simulate stages from a given stage and state. Oven air follows the dial with a lag.
function simulate(phases, from, m0, k, elapsed0, air0){
  let m = m0, air = air0, t = 0, el = elapsed0 || 0; const traj = [{t:0, m}], ends = [];
  for (let i = from; i < phases.length; i++){
    const p = phases[i];
    if (p.pan){ t += p.min - el; m = Math.max(m, p.endMeat); traj.push({t, m}); ends.push(t); el = 0; continue; }
    const A = p.dial + offsetAt(p.dial);
    while (true){
      if (p.min != null ? el >= p.min : m >= p.meat) break;
      if (t > 600) return {total: Infinity, traj, ends};
      air += (A - air) * (1 - Math.exp(-.5 / 8)); m += k * (air - m) * .5; t += .5; el += .5;
      if (t % 2 === 0) traj.push({t, m});
    }
    traj.push({t, m}); ends.push(t); el = 0;
  }
  return {total: t, traj, ends};
}
function planFor(cut, methodId, target, weight, eat, finish){
  const meth = METHODS[methodId] || METHODS.classic, lf = learnFactor(cut.id), k = kModel(cut, weight) * lf;
  const pan = panFinish(cut, methodId); finish = pan ? 'pan' : finish || defaultFinish(cut);
  const carry = pan ? {gain:0, n:0} : carryFor(cut.id, finish), pull = target - carry.gain;
  const start = live.meat != null && live.meat < 30 ? live.meat : 4;
  const avail = (eat - Date.now()) / 60000 - cut.rest + 3;   // small tolerance so a plan stays put at its own put-in time
  let phases = meth.build(cut, pull), sim = simulate(phases, 0, start, k, 0, phases[0].dial ?? 20);
  const fi = phases.findIndex(p => p.flex), late = sim.total > avail;
  if (late && fi >= 0){
    for (let d = phases[fi].dial + 10; d <= phases[fi].range[1]; d += 10){
      const ph = meth.build(cut, pull, d), s2 = simulate(ph, 0, start, k, 0, ph[0].dial ?? 20);
      phases = ph; sim = s2; if (s2.total <= avail) break;
    }
  }
  const putIn = new Date(eat - (sim.total + cut.rest) * 60000);
  return {cut, meth, methodId, target, pull, finish, carry, eat, k, phases, sim, putIn, learned: lf !== 1, late: sim.total > avail,
    readyAt: sim.total > avail ? new Date(Date.now() + (sim.total + 5 + cut.rest) * 60000) : eat};
}
function stepText(p, prev){
  if (p.pan) return 'Out of the oven, sear in a hot pan';
  if (!prev) return `In the oven at dial ${p.dial}°C`;
  return p.dial > prev.dial ? `Turn the dial up to ${p.dial}°C` : `Turn the dial down to ${p.dial}°C`;
}
function eatTime(){
  if (draft.whenH > 0){ const d = new Date(Date.now() + draft.whenH * 3600000); d.setSeconds(0,0); d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5); return d; }
  if (!draft.eatAt) return null;
  const [h, m] = draft.eatAt.split(':').map(Number), d = new Date(); d.setHours(h, m, 0, 0);
  if (d < Date.now()) d.setDate(d.getDate() + 1);
  return d;
}
function plan(){
  draft.weight = num($('inWeight').value);
  if (draft.whenH === 0) draft.eatAt = $('inEat').value || null;
  const cut = cutById(draft.cut), ms = methodsFor(cut);
  if (!ms.includes(draft.method)) draft.method = ms[0];
  LS.set('gp_draft', draft);
  $('segMethod').innerHTML = ms.map(id => `<button class="${id === draft.method ? 'on' : ''}" onclick="setMethod('${id}')">${METHODS[id].n}</button>`).join('');
  $('segMethod').classList.toggle('hide', ms.length < 2);
  const pan = panFinish(cut, draft.method), fin = draft.finish || defaultFinish(cut);
  $('segFinish').innerHTML = pan ? '' : Object.entries(FINISH).map(([id, n]) => `<button class="${id === fin ? 'on' : ''}" onclick="setFinish('${id}')">${n}</button>`).join('');
  $('segFinish').classList.toggle('hide', pan);
  const box = $('planBox'), eat = eatTime();
  curPlan = null;
  if (cut.whole && !draft.weight){ box.innerHTML = '<div class="why">Add the weight so the timing fits this size.</div>'; return; }
  if (!eat){ box.innerHTML = '<div class="why">Pick a time to eat.</div>'; return; }
  const p = curPlan = planFor(cut, draft.method, draft.target ?? cut.t, draft.weight, eat, fin);
  const best = cooks.filter(c => c.cut === cut.id && (c.method || 'classic') === p.methodId && c.review?.overall).sort((a, b) => b.review.overall - a.review.overall)[0];
  const putNow = p.putIn - Date.now() < 5 * 60000, t0 = putNow ? Date.now() : +p.putIn;
  const rows = [];
  if (p.phases[0].dial != null) rows.push([putNow ? 'Now' : fmtTime(new Date(t0 - 15 * 60000)), `Preheat to ${p.phases[0].dial}°C`]);
  p.phases.forEach((ph, i) => {
    const at = i === 0 ? t0 : t0 + p.sim.ends[i-1] * 60000;
    rows.push([i === 0 ? (putNow ? 'Then' : fmtTime(new Date(at))) : fmtTime(new Date(at)),
      i === 0 ? (ph.dial != null ? `In the oven, ${ph.name.toLowerCase()} at ${ph.dial}°C` : 'In the oven') : stepText(ph, p.phases[i-1]),
      i === 0 ? '' : p.phases[i-1].meat != null ? `at ${p.phases[i-1].meat}°C inside` : p.phases[i-1].min ? `after ${p.phases[i-1].min} min` : '']);
  });
  const tEnd = fmtTime(new Date(t0 + p.sim.total * 60000));
  if (p.finish === 'off') rows.push([tEnd, `Oven off at ${p.pull}°C, door shut`, `coasts to about ${p.target}°C, probe stays in`]);
  else if (p.finish === 'out') rows.push([tEnd, `Out at ${p.pull}°C`, `rises to about ${p.target}°C as it rests${cut.rest ? ', ' + cut.rest + ' min' : ''}`]);
  else rows.push([tEnd, `Out at ${p.target}°C`, cut.rest ? `rest ${cut.rest} min` : '']);
  rows.push([fmtTime(p.late ? p.readyAt : p.eat), 'Eat', '']);
  box.innerHTML = `
    <div class="goal"><b>${p.meth.n}</b><span>${p.meth.goal}</span></div>
    <div class="steps">${rows.map(r => `<div><time>${r[0]}</time><span>${r[1]}${r[2] ? `<small>${r[2]}</small>` : ''}</span></div>`).join('')}</div>
    <div class="why" style="${p.late ? 'color:var(--warn)' : ''}">${p.late ? `Too tight for ${fmtTime(p.eat)}; ready about ${fmtTime(p.readyAt)}.${cut.whole ? ' Butterflying or cutting it up is much faster.' : ''} ` : ''}${best ? `Your best with this method: ${best.review.overall}/5. ` : ''}${p.learned ? 'Timing adjusted from your past cooks.' : 'First estimate: it learns from each cook.'}</div>
    ${p.finish !== 'pan' ? `<div class="why">${p.carry.n ? `Finishes ${p.carry.gain}°C early: your ${cut.n.toLowerCase()} rose that much after ${p.finish === 'off' ? 'switch-off' : 'coming out'} (${p.carry.n} cook${p.carry.n > 1 ? 's' : ''}).` : `Finishes ${p.carry.gain}°C early to allow for the rise after ${p.finish === 'off' ? 'switch-off' : 'coming out'}. A starting estimate: leave the probe in to the end and it learns your actual rise.`}</div>` : ''}
    <div class="why">Probe: ${cut.p}</div>`;
}
function setMethod(id){ draft.method = id; plan(); }
function setFinish(id){ draft.finish = id; plan(); }
function cutChanged(){ const c = cutById($('selCut').value); draft.cut = c.id; draft.target = c.t; draft.method = methodsFor(c)[0]; draft.finish = null; renderDone(); plan(); }
function renderDone(){
  const c = cutById(draft.cut), seg = $('segDone');
  if (c.red){ seg.classList.remove('hide'); seg.innerHTML = DONE.map(d => `<button class="${draft.target === d.t ? 'on' : ''}" onclick="setDone(${d.t})">${d.n} ${d.t}°</button>`).join(''); }
  else { seg.classList.add('hide'); seg.innerHTML = ''; }
  $('inWeight').placeholder = c.whole ? 'Weight g' : 'Total g';
}
function setDone(t){ draft.target = t; renderDone(); plan(); }

// ---------- Cook lifecycle ----------
function startCook(){
  const c = cutById(draft.cut), p = curPlan;
  const phases = p ? p.phases : METHODS.classic.build(c, draft.target ?? c.t);
  const now = live.t || Date.now();
  cook = {id:'c' + Date.now(), start: now, cut:c.id, cutName:c.n, target:draft.target ?? c.t, weight:draft.weight,
    method: p?.methodId || 'classic', phases, phase: 0, phaseStart: now, k: p?.k ?? kModel(c, draft.weight),
    dial: phases[0].dial ?? null, eatAt: p?.eat ? hhmm(p.eat) : null, planMins: p ? Math.round(p.sim.total) : null, safety: !!c.s, samples: [],
    dialLog: phases[0].dial != null ? [{t: now, d: phases[0].dial}] : []};
  const tg = cook.target, fin = p ? p.finish : panFinish(c, cook.method) ? 'pan' : draft.finish || defaultFinish(c);
  const cg = p ? p.carry.gain : fin === 'pan' ? 0 : carryFor(c.id, fin).gain;
  Object.assign(cook, {finish: fin, carryPlan: cg, pull: r1(tg - cg)});
  fired = {}; LS.set('gp_current', cook); keepAwake(); askNotify(true); go('cook');
}
// Older cooks have no stages: treat them as one flexible roast.
function phasesOf(c){
  if (!c.phases){ const cut = cutById(c.cut); c.phases = METHODS.classic.build(cut, c.target, c.dial ?? undefined); c.phase = 0; c.phaseStart = c.start; }
  const last = c.phases[c.phases.length - 1]; if (last.meat != null) last.meat = pullOf(c);
  return c.phases;
}
function logDial(d){
  const l = dialLogOf(cook);
  if (!l.length || l[l.length-1].d !== d){ l.push({t: live.t || Date.now(), d}); cook.dial = d; fired.resp = false; }
  const ph = phasesOf(cook)[cook.phase]; if (ph?.flex) ph.dial = d;
  LS.set('gp_current', cook);
}
// Move to the next stage when its time or temperature is reached, and tell the cook what to do.
function checkPhase(){
  const ph = phasesOf(cook), i = cook.phase, p = ph[i];
  if (!p || i >= ph.length - 1 || live.meat == null) return;
  const el = (live.t - cook.phaseStart) / 60000;
  const done = p.min != null ? el >= p.min : live.meat >= p.meat;
  if (!done) return;
  cook.phase = i + 1; cook.phaseStart = live.t; const n = ph[i + 1];
  LS.set('gp_current', cook);
  const say = n.pan ? `${n.tip}` : `${stepText(n, p)}. ${n.tip}`;
  alarm(say, () => { if (n.dial != null) logDial(n.dial); render(); }, n.dial != null ? `Done, dial at ${n.dial}°C` : 'Done');
}

// A cook left open, then reused days later: save the old part to History and keep the new part live.
const STALE = 3 * 3600000;
function splitStale(){
  if (!cook || cook.samples.length < 2) return false;
  const s = cook.samples; let i = -1;
  for (let j = s.length - 1; j > 0; j--) if (s[j].t - s[j-1].t > STALE){ i = j; break; }
  if (i < 0) return false;
  const old = Object.assign({}, cook, {id: cook.id + 'a', samples: s.slice(0, i), end: s[i-1].t, pulledAt: s[i-1].m,
    dialLog: (cook.dialLog || []).filter(e => e.t < s[i].t)});
  old.summary = summarise(old); cooks.unshift(old); LS.set('gp_cooks', cooks);
  cook.samples = s.slice(i); cook.start = s[i].t; cook.id = 'c' + s[i].t;
  cook.dialLog = (cook.dialLog || []).filter(e => e.t >= cook.start); cook.dial = null; cook.eatAt = null; fired = {};
  LS.set('gp_current', cook); liveBuf = cook.samples.slice(-400);
  showAlarm(`Your cook from ${new Date(old.start).toLocaleDateString('en-AU', {weekday:'short', day:'numeric', month:'short'})} is saved in History for review. This screen now shows today's cook.`, false);
  return true;
}
// ---------- Coast: track the rise after it comes out or the oven goes off ----------
function startCoast(mode, auto){
  if (!cook || cook.coast || live.meat == null) return;
  cook.coast = {mode, t: live.t, m: r1(live.meat), peak: r1(live.meat), peakT: live.t, auto: !!auto};
  if (mode === 'off'){ const l = dialLogOf(cook); if (!l.length || l[l.length-1].d !== 0){ l.push({t: live.t, d: 0}); cook.dial = 0; } }
  fired.target = fired.early = 1;
  LS.set('gp_current', cook);
}
// Taken out of the oven without telling the app: the oven sensor falls to kitchen air.
function autoOut(){
  if (!cook || cook.coast || live.meat == null || live.oven == null) return;
  const ph = phasesOf(cook); if ((cook.phase || 0) < ph.length - 1 || ph[cook.phase || 0].pan) return;
  if (live.meat < pullOf(cook) - 4 || live.oven > 70) return;
  const prev = cook.samples.filter(x => x.o != null && live.t - x.t >= 60000 && live.t - x.t <= 300000);
  if (prev.length && Math.max(...prev.map(x => x.o)) > 100) startCoast('out', true);
}
function coastResult(k, partial){ return {mode: k.mode, from: k.m, peak: k.peak, gain: r1(k.peak - k.m), mins: Math.round((k.peakT - k.t) / 60000), auto: k.auto, partial: !!partial}; }
function trackCoast(){
  const k = cook?.coast; if (!k || k.done || live.meat == null) return;
  if (live.meat > k.peak){ k.peak = r1(live.meat); k.peakT = live.t; }
  const since = (live.t - k.t) / 60000;
  if (!((since >= 2 && live.meat <= k.peak - .8 && live.t - k.peakT >= 60000) || since > 60)) return;
  k.done = 1; cook.carry = coastResult(k); LS.set('gp_current', cook);
  const how = k.mode === 'off' ? 'switch-off' : 'coming out';
  if (cook.safety && !safetyStatus(cook).ok){
    alarm(`Peaked at ${k.peak}°C and now cooling, without a safe hold. Put it back in a hot oven for 5 to 10 minutes and watch for 75°C.`);
  } else {
    const msg = `Peaked at ${k.peak}°C, up ${cook.carry.gain}°C after ${how}. Ready to carve. Leave it as long as you like, then tap Finish cook.`;
    showAlarm(msg, false); notify(msg);
  }
}
function stopCook(){
  if (!cook) return;
  if (cook.coast && !cook.coast.done){ const k = cook.coast; cook.carry = coastResult(k, live.t - k.peakT < 60000 || live.t - k.t < 120000); }
  cook.end = live.t || Date.now(); cook.pulledAt = cook.coast ? cook.coast.m : r1(live.meat); cook.summary = summarise(cook);
  cooks.unshift(cook); LS.set('gp_cooks', cooks); reviewCook = cook; cook = null; LS.set('gp_current', null);
  openReview(reviewCook);
}
// ---------- Oven model: dial vs air at the meat ----------
const SETTLE = 12;   // minutes an oven takes to settle after a dial change
function dialLogOf(c){ if (!c.dialLog) c.dialLog = c.dial != null ? [{t:c.start, d:c.dial}] : []; return c.dialLog; }
function dialNow(){ const l = cook ? dialLogOf(cook) : []; return l.length ? l[l.length-1] : null; }
// Settled stretches of a cook: average air temp minus the dial that was set.
function segOffsets(c){
  const log = dialLogOf(c), out = [];
  log.forEach((e, i) => {
    const t0 = e.t + SETTLE * 60000, t1 = i + 1 < log.length ? log[i+1].t : (c.end || live.t);
    const s = c.samples.filter(x => x.o != null && x.t >= t0 && x.t <= t1);
    if (s.length >= 10) out.push({d:e.d, off: avg(s.map(x => x.o)) - e.d});
  });
  return out;
}
function offsetAt(d){
  if (cook){ const cur = segOffsets(cook).filter(x => x.d === d); if (cur.length) return cur[cur.length-1].off; }
  const all = cooks.flatMap(segOffsets); if (!all.length) return 0;
  const near = all.filter(x => Math.abs(x.d - d) <= 30);
  return median((near.length ? near : all).map(x => x.off));
}
function dialFor(air){ let d = air - offsetAt(air); d = air - offsetAt(d); return Math.round(d / 10) * 10; }
function ovenModelText(){
  const all = cooks.flatMap(segOffsets);
  if (!all.length) return 'Log the dial setting during cooks (tap Oven air) and the app learns how far your oven runs from its dial.';
  const by = {}; for (const x of all){ const k = Math.round(x.d / 20) * 20; (by[k] = by[k] || []).push(x.off); }
  return 'Learned so far: ' + Object.keys(by).sort((a,b) => a - b).map(k => { const o = Math.round(median(by[k])); return `around dial ${k}, air at the meat runs ${o >= 0 ? '+' : ''}${o}°C`; }).join('; ') + '.';
}

// ---------- Sheets ----------
function openSheet(title, html, onOk, okLabel){
  $('shTitle').textContent = title; $('shBody').innerHTML = html; $('sheet').classList.remove('hide'); $('shOk').textContent = okLabel || 'Set';
  $('shOk').onclick = () => { onOk(); closeSheet(); if (cook) LS.set('gp_current', cook); render(); };
}
function closeSheet(){ $('sheet').classList.add('hide'); }
function stepper(id, val, step){ return `<div class="step"><button onclick="bump('${id}',-${step})" aria-label="Lower">−</button><output id="${id}">${val}</output><button onclick="bump('${id}',${step})" aria-label="Higher">+</button></div>`; }
function bump(id, d){ const o = $(id); o.textContent = Math.max(0, (+o.textContent || 0) + d); }
function chips(vals, id, fmt){ return `<div class="chips">${vals.map(v => `<button onclick="$('${id}').textContent=${v}">${fmt ? fmt(v) : v}</button>`).join('')}</div>`; }
function openDial(){
  if (!cook) return;
  const c = cutById(cook.cut), cur = dialNow()?.d ?? lastAdvice.dial ?? c.oven[1], vals = [];
  for (let v = c.oven[0]; v <= c.oven[2]; v += 20) vals.push(v);
  const hint = lastAdvice.dial != null && lastAdvice.dial !== dialNow()?.d ? `<div class="note">Suggested now: dial ${lastAdvice.dial}°C.</div>` : '<div class="note">Enter what the oven dial is set to. The app compares it with the air temperature at the meat.</div>';
  const off = !cook.coast && cook.finish !== 'pan' ? `<button class="ghost" onclick="closeSheet();startCoast('off');render()">I've switched the oven off</button>` : '';
  openSheet('Oven dial setting', hint + stepper('shDial', cur, 10) + chips(vals, 'shDial', v => v + '°') + off, () => {
    logDial(+$('shDial').textContent);
  });
}
function openTarget(){
  if (!cook) return;
  const c = cutById(cook.cut), vals = c.red ? DONE.map(d => d.t) : [c.t];
  openSheet('Target inside the meat', stepper('shTgt', cook.target, 1) + chips(vals, 'shTgt', v => v + '°'), () => {
    cook.target = +$('shTgt').textContent; cook.pull = r1(cook.target - (cook.carryPlan || 0)); fired.target = fired.early = false;
  });
}
function openEat(){
  if (!cook) return;
  const base = cook.eatAt || hhmm(new Date(Date.now() + 3600000));
  openSheet('When do you want to eat?', `<input id="shEat" type="time" value="${base}" style="font-size:28px;text-align:center;min-height:64px">
    <div class="chips"><button onclick="shiftEat(-15)">15 min earlier</button><button onclick="shiftEat(15)">15 min later</button><button onclick="shiftEat(30)">30 min later</button><button onclick="shiftEat(60)">1 hr later</button></div>`, () => { cook.eatAt = $('shEat').value || null; });
}
function shiftEat(m){ const [h, mm] = $('shEat').value.split(':').map(Number), d = new Date(); d.setHours(h, mm + m, 0, 0); $('shEat').value = hhmm(d); }
function planBar(m, p){
  const tot = (p.eat - m.putIn) / 60000, c = m.mins / tot * 100, r = p.cut.rest / tot * 100;
  return `<i style="flex:${c};background:linear-gradient(90deg,var(--ember),var(--gold))"></i>${p.cut.rest ? `<i style="flex:${r};background:var(--steel)"></i>` : ''}<i style="flex:${Math.max(100 - c - r, 2)};background:rgba(255,255,255,.12)"></i>`;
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
let alarmCb = null;
function showAlarm(text, loud, cb, label){ $('alarmText').textContent = text; $('alarmOk').textContent = label || 'OK'; alarmCb = cb || null; $('alarm').classList.remove('hide'); if (loud){ navigator.vibrate?.([400,200,400,200,400]); clearInterval(beepT); beep(); beepT = setInterval(beep, 1200); notify(text); } }
function alarm(text, cb, label){ showAlarm(text, true, cb, label); }
function ackAlarm(){ $('alarm').classList.add('hide'); clearInterval(beepT); navigator.vibrate?.(0); const cb = alarmCb; alarmCb = null; cb?.(); }
function testAlarm(){ alarm('This is the alarm you will hear.'); }
async function askNotify(quiet){ if (!('Notification' in window)) return; if (Notification.permission === 'default') await Notification.requestPermission(); if (!quiet) showAlarm('Notifications: ' + Notification.permission, false); }
async function notify(text){ try{ if (Notification.permission !== 'granted') return; const r = await navigator.serviceWorker?.getRegistration(); r ? r.showNotification('Probe', {body:text, tag:'probe', renotify:true, vibrate:[300,100,300]}) : new Notification('Probe', {body:text}); }catch(e){} }
function checkAlarms(){
  if (!cook || live.meat == null) return; const t = cook.target;
  if (!$('alarm').classList.contains('hide')) return;
  checkPhase(); if (!$('alarm').classList.contains('hide')) return;
  const pull = pullOf(cook), fin = cook.finish, mt = live.meat.toFixed(1);
  if (!cook.coast && fin !== 'pan' && fin){
    const act = fin === 'off' ? 'switch the oven off' : 'take it out';
    if (!fired.early && live.meat >= pull - settings.early && live.meat < pull){ fired.early = 1; alarm(`Get ready: ${mt}°C. At ${pull}°C, ${act}.`); }
    if (!fired.target && live.meat >= pull){ fired.target = 1;
      if (fin === 'off') alarm(`Switch the oven off now (${mt}°C) and keep the door shut. Leave the probe in: it should coast to about ${t}°C.`, () => { startCoast('off'); render(); }, 'Done, oven off');
      else alarm(`Take it out now (${mt}°C) and rest it with the probe still in. It should rise to about ${t}°C.`, () => { startCoast('out'); render(); }, "Done, it's out");
    }
  } else if (!cook.coast){
    if (!fired.early && live.meat >= t - settings.early && live.meat < t){ fired.early = 1; alarm(`Nearly there: ${live.meat.toFixed(0)}°C of ${t}°C`); }
    if (!fired.target && live.meat >= t){ fired.target = 1; alarm(`Ready: ${live.meat.toFixed(0)}°C. Take it out to rest.`); }
  }
  const sf = safetyStatus(cook); if (sf.ok && !fired.safe && !fired.target && cook.phase >= phasesOf(cook).length - 1){ fired.safe = 1; alarm(sf.text); }
  if (!fired.batt && live.t - cook.start > 5 * 3600000){ fired.batt = 1; alarm('The probe has been running 5 hours. Its battery usually lasts 5 to 6, so recharge it after this cook.'); }
  if (!fired.danger && dangerMin(cook) > settings.dangerHrs * 60){ fired.danger = 1; alarm(`Over ${settings.dangerHrs} hours between 5 and 60°C. Turn the oven up.`); }
}

// ---------- Render ----------
let lastAdvice = {};
let chartRange = LS.get('gp_range', 0);   // minutes shown; 0 = whole cook
function setRange(r){ chartRange = r; LS.set('gp_range', r); document.querySelectorAll('#rng button').forEach(b => b.classList.toggle('on', +b.dataset.r === r)); render(); }
function line(id, cls, html){ const el = $(id); el.className = 'line ' + (cls || ''); el.classList.toggle('hide', !html); el.querySelector('span').innerHTML = html || ''; }
function eatDate(){
  if (!cook?.eatAt) return null;
  const [hh, mm] = cook.eatAt.split(':').map(Number), d = new Date(live.t || Date.now()); d.setHours(hh, mm, 0, 0);
  if (d < (live.t || Date.now()) - 3 * 3600000) d.setDate(d.getDate() + 1);
  return d;
}
// Air temperature the meat will see: what the oven is settling to, or what it is now.
function projectedAir(a){
  const dn = dialNow(); const age = dn ? (live.t - dn.t) / 60000 : 99;
  return age < SETTLE ? {air: dn.d + offsetAt(dn.d), settling: true, until: new Date(dn.t + SETTLE * 60000)} : {air: a.oven, settling: false};
}
function etaWith(a, A, tgt){
  if (!a || a.meat == null) return null;
  if (a.meat >= tgt) return 0;
  if (a.k > 0 && A > tgt + .5) return Math.log((A - a.meat) / (A - tgt)) / a.k;
  return Infinity;
}
// Forecast the rest of the cook through its remaining stages.
function forecast(a){
  if (live.meat == null) return null;
  const ph = phasesOf(cook), k = a?.k > 0 ? a.k : cook.k || .008;
  const el = (live.t - (cook.phaseStart || cook.start)) / 60000;
  return simulate(ph, cook.phase || 0, live.meat, k, el, live.oven ?? ph[cook.phase || 0].dial ?? 20);
}
function advise(a, pa, fc){
  const c = cutById(cook.cut), ph = phasesOf(cook), i = cook.phase || 0, p = ph[i], m = live.meat, eat = eatDate(), dn = dialNow(), cur = dn?.d, rest = c.rest;
  if (cook.coast){ const k = cook.coast;
    if (k.done) return {cls:'ok', text:`Peaked at ${k.peak}°C. Carve when you're ready, then tap Finish cook.`};
    return {cls:'ok', text:`<b>${k.mode === 'off' ? 'Oven off, coasting' : 'Resting'}</b>: peak so far ${k.peak}°C, from ${k.m}°C at ${k.mode === 'off' ? 'switch-off' : 'pull'}. Leave the probe in so the app learns how far this cut rises.`};
  }
  const pull = pullOf(cook), fin = cook.finish;
  if (m >= pull && i >= ph.length - 1){
    const late = eat && eat - live.t > (rest + 15) * 60000 ? ` Eating later? Rest it under foil, or hold it at <b>dial 80</b> to keep it above 60°C until about ${fmtTime(new Date(eat - rest * 60000))}.` : '';
    if (fin === 'off') return {cls:'warn', text:`At the switch-off point. <b>Turn the oven off</b> and keep the door shut.`};
    if (fin === 'out') return {cls:'warn', text:`At the pull point. <b>Take it out</b> and rest it with the probe in.${late}`};
    if (late) return {cls:'ok', text:'Ready early.' + late};
    return null;
  }
  const next = ph[i + 1];
  const lc = x => x.charAt(0).toLowerCase() + x.slice(1);
  const nextTxt = next ? ` Next: ${lc(stepText(next, p))} ${p.min != null ? 'at ' + fmtTime(new Date(cook.phaseStart + p.min * 60000)) : 'at ' + p.meat + '°C inside'}.` : '';
  if (!p.flex){
    const left = p.min != null ? `${Math.max(0, Math.ceil(p.min - (live.t - cook.phaseStart) / 60000))} min left` : `until ${p.meat}°C inside`;
    return {cls:'', text:`<b>${p.name}</b>${p.pan ? '' : ' at dial ' + p.dial + '°C'}, ${left}. ${p.tip}${nextTxt}`};
  }
  if (!a || !(a.k > 0)) return {cls:'', text:`<b>${p.name}</b> at dial ${p.dial}°C. ${p.tip}${nextTxt}`};
  // Did the oven respond to the last change?
  const log = cook.dialLog || [];
  if (log.length > 1){
    const e = log[log.length-1], q = log[log.length-2], age = (live.t - e.t) / 60000, exp = e.d - q.d;
    if (age >= 10 && age <= 30 && Math.abs(exp) >= 15){
      const before = cook.samples.filter(x => x.o != null && x.t <= e.t && x.t > e.t - 180000).map(x => x.o);
      const after = cook.samples.filter(x => x.o != null && x.t > live.t - 180000).map(x => x.o);
      if (before.length && after.length && (avg(after) - avg(before)) * Math.sign(exp) < .3 * Math.abs(exp))
        return {cls:'bad', text:`The oven has not responded to dial ${e.d}°C. Check the dial and that the door is shut.`};
    }
  }
  // Landing: near the end, never add heat. Hold, or slow it down if it is climbing fast.
  if (!next && fin && fin !== 'pan' && m >= pull - landBand(cook)){
    const [lo, hi] = p.range || c.oven;
    const endTxt = `${fin === 'off' ? 'Oven off' : 'Out'} at ${pull}°C${fc?.total > 0 && fc.total !== Infinity ? ', about ' + fmtTime(new Date(live.t + fc.total * 60000)) : ''}.`;
    if (a.slope > .8){
      const d = cur != null ? Math.max(lo, cur - 20) : null;
      if (d == null || d < cur) return {cls:'warn', dial:d ?? undefined, text:`<b>Landing</b>: climbing ${a.slope.toFixed(1)}°C a minute. Turn the dial down ${d != null ? 'to <b>' + d + '°C</b>' : '20°C'} for a gentler finish. ${endTxt}`};
    }
    const M = eat ? (eat - live.t) / 60000 - rest : null;
    const e = M > 1 ? Math.exp(-a.k * M) : 0, needL = M > 1 ? Math.max(lo, Math.min(hi, dialFor((pull - e * m) / (1 - e)))) : null;
    if (!(cur != null && needL != null && needL <= cur - 10 && M > 3 && !pa.settling))
      return {cls:'ok', dial:cur ?? undefined, text:`<b>Landing</b>: hold the dial${cur != null ? ' at ' + cur + '°C' : ''}. ${M != null && M < (fc?.total ?? 0) ? 'If time is tight, eat a few minutes later rather than turning it up. ' : ''}${endTxt}`};
  }
  if (pa.settling) return {cls:'', text:`<b>${p.name}</b>: oven settling at dial ${cur}°C. Next check about ${fmtTime(pa.until)}.${nextTxt}`};
  if (!eat) return {cls:'', text:`<b>${p.name}</b> at dial ${cur ?? p.dial}°C. Tap Ready to set when you want to eat, and the app will coach the oven.${nextTxt}`};
  // Time left for this flexible stage once later stages and the rest are allowed for.
  const tgt = p.meat, later = next ? simulate(ph, i + 1, tgt, a.k, 0, pa.air).total : 0;
  const M = (eat - live.t) / 60000 - rest - later, [lo, hi] = p.range || c.oven;
  const etaStage = etaWith(a, pa.air, tgt);
  const solve = mins => { const e = Math.exp(-a.k * mins); return (tgt - e * m) / (1 - e); };
  if (M <= 3){
    return {cls:'bad', dial:hi, text:`Behind for ${fmtTime(eat)}. Set the dial to <b>${hi}°C</b> and expect to eat about ${fmtTime(new Date(live.t + (fc?.total ?? 30) * 60000 + rest * 60000))}.`};
  }
  const needAir = solve(M), need = Math.max(lo, Math.min(hi, dialFor(needAir)));
  const ref = cur ?? dialFor(a.oven);
  if (etaStage !== Infinity && Math.abs(etaStage - M) <= 10 || Math.abs(need - ref) < 10)
    return {cls:'ok', dial:ref, text:`On track for ${fmtTime(eat)}. Leave the dial${cur != null ? ' at ' + cur + '°C' : ''}.${nextTxt}`};
  if (need > ref){
    if (need >= hi && needAir > hi + offsetAt(hi) + 5) return {cls:'bad', dial:hi, text:`Running late for ${fmtTime(eat)}. Set the dial to <b>${hi}°C</b>, the most for this stage, and expect to eat about ${fmtTime(new Date(live.t + ((fc?.total ?? 0) + rest) * 60000))}.`};
    return {cls:'warn', dial:need, text:`Running late for ${fmtTime(eat)}. Set the dial to <b>${need}°C</b>${cur != null ? ' (now ' + cur + ')' : ''}.`};
  }
  if (need <= lo) return {cls:'', dial:lo, text:`Well ahead of ${fmtTime(eat)}. <b>${lo}°C</b> is the lowest dial for this stage; rest it under foil if it finishes early.`};
  return {cls:'', dial:need, text:`Ahead of ${fmtTime(eat)}. Turn the dial down to <b>${need}°C</b>${cur != null ? ' (now ' + cur + ')' : ''} for a gentler, juicier finish.`};
}

function render(){
  $('rawView').textContent = live.raw ? 'Last reading from the probe: ' + live.raw : '';
  if (!cook || page !== 'cook') return;
  const t = cook.target, m = live.meat, ph = phasesOf(cook), p = ph[cook.phase || 0];
  $('vMeat').textContent = m == null ? '--' : m.toFixed(1) + '°';
  $('vCut').textContent = cook.cutName + (ph.length > 1 ? ', ' + p.name.toLowerCase() : '');
  $('vOven').textContent = live.oven == null ? '--' : Math.round(live.oven) + '°';
  const dn = dialNow(); $('vDial').textContent = p.pan ? 'In the pan' : dn ? 'Dial ' + dn.d + '°' : 'Set dial';
  $('vTarget').textContent = t + '°';
  const eat = eatDate(); $('vEat').textContent = eat ? 'Eat ' + fmtTime(eat) : 'Set eat time';
  const s0 = cook.samples.find(x => x.m != null)?.m ?? 4, frac = m == null ? 0 : Math.max(0, Math.min(1, (m - s0) / Math.max(t - s0, 1)));
  $('arc').setAttribute('stroke-dasharray', `${(405 * frac).toFixed(1)} 540`);
  document.documentElement.style.setProperty('--glow', frac >= 1 ? 'rgba(111,211,154,.22)' : `rgba(255,138,61,${(.06 + .2 * frac).toFixed(3)})`);

  const a = analyse(), pa = a ? projectedAir(a) : {}, fc = a ? forecast(a) : null;
  const pull = pullOf(cook), eta = m == null ? null : (cook.coast || m >= pull) && cook.phase >= ph.length - 1 ? 0 : fc ? fc.total : null;
  $('vPull').textContent = cook.finish && cook.finish !== 'pan' && pull !== t ? (cook.finish === 'off' ? 'off' : 'out') + ' at ' + pull + '°' : 'inside';
  $('vReady').textContent = eta == null || eta === Infinity ? '--' : eta === 0 ? 'Now' : fmtTime(new Date(live.t + eta * 60000));
  if (m == null) line('lEta', '', 'Waiting for the probe.');
  else if (cook.coast) line('lEta', '', `${cook.coast.mode === 'off' ? 'Oven off' : 'Out'} at ${cook.coast.m}°C, ${fmtMin((live.t - cook.coast.t) / 60000)} ago. Now ${m.toFixed(1)}°C.`);
  else if (eta === 0) line('lEta', 'ok', cook.finish === 'off' ? 'At the switch-off point.' : `At ${cook.finish === 'out' ? 'the pull point' : 'target'}. Take it out${cutById(cook.cut).rest ? ' and rest ' + cutById(cook.cut).rest + ' min' : ''}.`);
  else if (!a) line('lEta', '', 'Measuring how fast it heats. Estimate in a few minutes.');
  else if (eta === Infinity || eta == null) line('lEta', 'warn', `Not heating fast enough to reach ${t}°C.`);
  else line('lEta', '', `About ${fmtMin(eta)} to go, ${a.slope >= 0 ? 'rising' : 'falling'} ${Math.abs(a.slope).toFixed(1)}°C a minute.`);

  let adv = m != null ? advise(a, pa, fc) : null;
  const dm = dangerMin(cook);
  if ((!adv || adv.cls === 'ok') && dm > 60 && m < 60) adv = {cls: dm > settings.dangerHrs * 60 ? 'bad' : 'warn', text:`${fmtMin(dm)} so far between 5 and 60°C. Keep the oven hot enough to move it along.`};
  lastAdvice = adv || {};
  line('lAdv', adv?.cls, adv?.text);
  const sf = safetyStatus(cook); line('lSafe', sf.ok ? 'ok' : '', sf.ok || m >= 55 ? sf.text : null);
  checkAlarms(); drawChart(t, a, pa, eta, eat, fc);
}

function drawChart(tgt, a, pa, eta, eat, fc){
  const cv = $('chart'), dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  if (!W || !H) return;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)){ cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext('2d'); g.setTransform(dpr,0,0,dpr,0,0); g.clearRect(0,0,W,H);
  const now = live.t, all = (cook ? cook.samples : liveBuf).filter(x => x.m != null || x.o != null);
  const span = chartRange ? chartRange * 60000 : Infinity;
  const src = all.filter(x => now - x.t <= span);
  if (src.length < 2) return;
  const t0 = chartRange ? Math.max(src[0].t, now - span) : src[0].t;
  let tEnd = now;
  const proj = [];
  if (fc && fc.total !== Infinity && eta > 0){
    for (const q of fc.traj) if (q.t <= 360) proj.push({t: now + q.t * 60000, m: q.m});
    if (proj.length) tEnd = proj[proj.length-1].t + 3 * 60000;
  }
  if (eat && +eat > tEnd && eat - now < 6 * 3600000) tEnd = +eat + 5 * 60000;
  const vals = src.flatMap(x => [x.m, x.o]).filter(v => v != null).concat(tgt);
  const ymax = Math.ceil((Math.max(...vals) + 5) / 25) * 25, L = 2, R = 34, T = 30, B = 16;
  const X = t => L + (t - t0) / Math.max(tEnd - t0, 1) * (W - L - R), Y = v => T + (1 - v / ymax) * (H - T - B);
  g.font = '11px Barlow, system-ui'; g.lineWidth = 1;
  const step = ymax > 150 ? 50 : 25;
  for (let v = 0; v <= ymax; v += step){ g.strokeStyle = 'rgba(255,255,255,.06)'; g.beginPath(); g.moveTo(L, Y(v)); g.lineTo(W - R, Y(v)); g.stroke(); g.fillStyle = '#56707f'; g.fillText(v + '°', W - R + 6, Y(v) + 4); }
  // eat marker
  if (eat && eat <= tEnd){ const x = X(eat); g.strokeStyle = 'rgba(111,211,154,.5)'; g.setLineDash([2,3]); g.beginPath(); g.moveTo(x, T); g.lineTo(x, H - B); g.stroke(); g.setLineDash([]); g.fillStyle = '#6fd39a'; g.textAlign = 'right'; g.fillText('eat ' + fmtTime(eat), x - 4, T + 24); g.textAlign = 'left'; }
  // target
  g.setLineDash([4,4]); g.strokeStyle = 'rgba(255,196,107,.55)'; g.beginPath(); g.moveTo(L, Y(tgt)); g.lineTo(W - R, Y(tgt)); g.stroke(); g.setLineDash([]);
  const pl = cook ? pullOf(cook) : tgt;
  if (pl < tgt){ g.setLineDash([1,4]); g.strokeStyle = 'rgba(111,211,154,.6)'; g.beginPath(); g.moveTo(L, Y(pl)); g.lineTo(W - R, Y(pl)); g.stroke(); g.setLineDash([]); g.fillStyle = '#6fd39a'; g.fillText(cook.finish === 'off' ? 'off' : 'out', W - R - 22, Y(pl) + 12); }
  // oven
  const path = (pts, k) => { g.beginPath(); let on = 0, pt = 0; for (const p of pts){ if (p[k] == null || p.t - pt > 300000){ pt = p.t; if (p[k] == null){ on = 0; continue; } on = 0; } pt = p.t; on ? g.lineTo(X(p.t), Y(p[k])) : g.moveTo(X(p.t), Y(p[k])); on = 1; } };
  g.strokeStyle = '#8fc3e6'; g.lineWidth = 1.8; path(src, 'o'); g.stroke();
  // meat with fill
  const mp = src.filter(p => p.m != null);
  const grd = g.createLinearGradient(0, T, 0, H - B); grd.addColorStop(0, 'rgba(255,138,61,.35)'); grd.addColorStop(1, 'rgba(255,138,61,0)');
  g.beginPath(); g.moveTo(X(mp[0].t), Y(0)); for (const p of mp) g.lineTo(X(p.t), Y(p.m)); g.lineTo(X(mp[mp.length-1].t), Y(0)); g.closePath(); g.fillStyle = grd; g.fill();
  g.strokeStyle = '#ff8a3d'; g.lineWidth = 2.4; path(mp, 'm'); g.stroke();
  // projection
  if (proj.length){ g.setLineDash([3,4]); g.strokeStyle = 'rgba(255,196,107,.9)'; g.lineWidth = 2; path(proj, 'm'); g.stroke(); g.setLineDash([]); }
  // now dot
  const lm = mp[mp.length-1]; g.fillStyle = '#ffc46b'; g.shadowColor = '#ff8a3d'; g.shadowBlur = 10; g.beginPath(); g.arc(X(lm.t), Y(lm.m), 3.5, 0, 7); g.fill(); g.shadowBlur = 0;
  // dial change ticks
  for (const e of (cook?.dialLog || [])){ if (e.t < t0) continue; const x = X(e.t); g.fillStyle = '#8fc3e6'; g.fillRect(x - .5, H - B - 6, 1, 6); g.fillText(e.d + '', x + 2, H - B - 1); }
  // clock ticks along the bottom
  const visMin = (tEnd - t0) / 60000, stepMin = [5,10,15,30,60,120].find(v => visMin / v <= 5) || 180;
  g.fillStyle = '#56707f'; g.textAlign = 'center';
  let tk = Math.ceil(t0 / (stepMin * 60000)) * stepMin * 60000;
  for (; tk <= tEnd; tk += stepMin * 60000){ const x = X(tk); if (x < 18 || x > W - R - 18) continue; g.fillRect(x - .5, H - B, 1, 3); g.fillText(fmtTime(new Date(tk)), x, H - 2); }
  g.textAlign = 'left';
  g.fillStyle = '#8fc3e6'; g.fillText('oven', L + 2, 12); g.fillStyle = '#ff8a3d'; g.fillText('meat', L + 34, 12);
  if (proj.length){ g.fillStyle = '#ffc46b'; g.fillText('forecast', L + 66, 12); }
}

// ---------- Review ----------
function openReview(c){
  reviewCook = c; const s = c.summary || {};
  $('revSummary').textContent = `${c.cutName}${c.weight ? ', ' + c.weight + ' g' : ''}: ${fmtMin(s.minutes ?? 0)}, out at ${c.pulledAt ?? '?'}°C, oven averaged ${s.avgOven ?? '?'}°C at the meat${c.dial ? ' (dial ' + c.dial + ')' : ''}.${c.carry ? ` ${c.carry.mode === 'off' ? 'Oven off' : 'Out'} at ${c.carry.from}°C, peaked at ${c.carry.peak}°C (up ${c.carry.gain}°C${c.carry.partial ? ', still rising when finished' : ''}).` : ''} ${s.safety || ''}`;
  document.querySelectorAll('#p-review .stars').forEach(el => {
    if (!el.children.length) for (let i = 1; i <= 5; i++) el.insertAdjacentHTML('beforeend', `<button data-v="${i}">${i}</button>`);
    [...el.children].forEach(b => { b.classList.remove('on'); b.onclick = () => { [...el.children].forEach(x => x.classList.remove('on')); b.classList.add('on'); }; });
  });
  const r = c.review || {};
  for (const k of ['doneness','juicy','crust','overall']) if (r[k] != null) document.querySelector(`#p-review .stars[data-k=${k}] [data-v="${r[k]}"]`)?.classList.add('on');
  $('revRest').value = r.rest ?? cutById(c.cut).rest; $('revNotes').value = r.notes ?? '';
  $('revPrep').textContent = prepSummary(c.prep) || 'Add product and prep details';
  go('review');
}
function saveReview(){
  const r = {at:Date.now()};
  document.querySelectorAll('#p-review .stars').forEach(el => { const s = el.querySelector('.on'); if (s) r[el.dataset.k] = isNaN(s.dataset.v) ? s.dataset.v : +s.dataset.v; });
  r.rest = num($('revRest').value); r.notes = $('revNotes').value.trim();
  reviewCook.review = r; const i = cooks.findIndex(x => x.id === reviewCook.id); if (i >= 0) cooks[i] = reviewCook;
  LS.set('gp_cooks', cooks); go('history');
}

// ---------- Prep details: what we bought and how we prepared it ----------
const BRANDS = ['Woolworths', 'Coles', 'Aldi', 'Butcher', 'Costco'];
const BRINES = ['None', 'Dry brine, few hours', 'Dry brine, overnight', 'Wet brine', 'Marinated'];
function recentVals(k, cutId){
  const seen = [], src = cooks.filter(c => !cutId || cutById(c.cut).g === cutById(cutId).g);
  for (const c of src){ const v = c.prep?.[k]; if (v && !seen.includes(v)) seen.push(v); if (seen.length >= 5) break; }
  return seen;
}
function prepSummary(p){ if (!p) return ''; return [p.brand, p.product, p.brine && p.brine !== 'None' ? p.brine.toLowerCase() : '', p.dried ? 'skin dried' : '', p.season].filter(Boolean).join(', '); }
function prepForm(p, cutId){
  p = p || {};
  const seg = (k, opts) => `<div class="chips" data-k="${k}">${opts.map(o => `<button class="${p[k] === o ? 'on' : ''}" onclick="pickChip(this)">${esc(o)}</button>`).join('')}</div>`;
  const brands = [...new Set([...BRANDS, ...recentVals('brand', cutId)])];
  const prods = recentVals('product', cutId), seas = recentVals('season', cutId);
  const dl = (id, vals) => `<datalist id="${id}">${vals.map(v => `<option value="${esc(v)}">`).join('')}</datalist>`;
  return `<div class="note">Recorded with the cook so Insights can show what works.</div>
    <div><label>Bought from</label>${seg('brand', brands)}</div>
    <div><label>Product</label><input id="pfProduct" list="dlProd" placeholder="e.g. free range whole chicken" value="${esc(p.product || '')}">${dl('dlProd', prods)}</div>
    <div><label>Prep</label>${seg('brine', BRINES)}</div>
    <div><label>Seasoning or marinade</label><input id="pfSeason" list="dlSeas" placeholder="e.g. peri peri" value="${esc(p.season || '')}">${dl('dlSeas', seas)}</div>
    <div class="chips" data-k="dried"><button class="${p.dried ? 'on' : ''}" onclick="this.classList.toggle('on')">Skin patted dry</button></div>`;
}
function pickChip(b){ const g = b.parentElement; const was = b.classList.contains('on'); [...g.children].forEach(x => x.classList.remove('on')); if (!was) b.classList.add('on'); }
function readPrep(){
  const v = k => document.querySelector(`#shBody .chips[data-k=${k}] .on`)?.textContent || null;
  return {brand: v('brand'), product: $('pfProduct').value.trim() || null, brine: v('brine'), season: $('pfSeason').value.trim() || null, dried: !!v('dried')};
}
function beginCook(){
  const last = cooks.find(c => c.cut === draft.cut && c.prep);
  openSheet('What are we cooking with?', prepForm(last?.prep, draft.cut) + `<button class="ghost" onclick="closeSheet();startCook()">Skip details</button>`,
    () => { startCook(); cook.prep = readPrep(); LS.set('gp_current', cook); }, 'Start cook');
}
function editPrep(){
  const c = reviewCook; if (!c) return;
  openSheet('What did we cook with?', prepForm(c.prep, c.cut), () => { c.prep = readPrep(); $('revPrep').textContent = prepSummary(c.prep) || 'Add product and prep details'; });
}

// ---------- History ----------
function renderHistory(){
  const h = $('histList');
  if (!cooks.length){ h.innerHTML = '<div class="note" style="padding:12px 0">Finished cooks and your reviews show up here. The planner uses them to time the next one.</div>'; return; }
  const best = {}; for (const c of cooks) if (c.review?.overall && (!best[c.cut] || c.review.overall > best[c.cut].review.overall)) best[c.cut] = c;
  h.innerHTML = cooks.map((c, i) => { const r = c.review;
    return `<div class="hist"><div class="m" onclick="viewCook(${i})" style="cursor:pointer"><b>${esc(c.cutName)}</b>${c.weight ? ', ' + c.weight + ' g' : ''}${best[c.cut] === c ? ' <span style="color:var(--ember)">best so far</span>' : ''}<small>${METHODS[c.method || 'classic']?.n || ''}${c.prep ? ', ' + esc(prepSummary(c.prep)) : ''}</small>
      <small>${new Date(c.start).toLocaleDateString('en-AU', {day:'numeric', month:'short'})}, ${fmtMin(c.summary?.minutes ?? 0)}, dial ${c.dial ?? '?'}°, out at ${c.pulledAt ?? '?'}°C</small>
      <small>${r ? `${r.overall ?? '-'}/5${r.doneness ? ', ' + (r.doneness === 'right' ? 'just right' : r.doneness) : ''}${r.notes ? '. ' + esc(r.notes) : ''}` : 'Not reviewed yet'}</small></div>
      <button class="ghost" onclick="openReview(cooks[${i}])">${r ? 'Edit' : 'Review'}</button></div>`; }).join('');
}
// A finished cook, replayed: the same look as the cooking screen, from saved readings.
function viewCook(i){
  const c = cooks[i]; if (!c) return;
  const s = c.samples.filter(x => x.m != null), last = s[s.length-1] || {}, cut = cutById(c.cut), r = c.review || {};
  const peak = s.length ? Math.max(...s.map(x => x.m)) : null, sf = safetyStatus(c);
  const d = new Date(c.start), endT = new Date(c.end || last.t || c.start);
  $('vwHead').innerHTML = `<b>${esc(c.cutName)}</b>${c.weight ? ', ' + c.weight + ' g' : ''}<small>${d.toLocaleDateString('en-AU', {weekday:'short', day:'numeric', month:'short'})}, ${fmtTime(d)} to ${fmtTime(endT)}, ${METHODS[c.method || 'classic']?.n || ''}${c.prep ? ', ' + esc(prepSummary(c.prep)) : ''}</small>`;
  $('vwMeat').textContent = (c.pulledAt ?? last.m ?? '--') + '°';
  $('vwTiles').innerHTML = [['Peak meat', peak != null ? peak.toFixed(1) + '°' : '--'], ['Oven avg', (c.summary?.avgOven ?? '--') + '°'], ['Cook time', fmtShort(c.summary?.minutes ?? 0)]]
    .map(([a, b]) => `<div class="tile glass"><small>${a}</small><b>${b}</b></div>`).join('');
  $('vwLines').innerHTML = [sf.text ? `<div class="line ${sf.ok ? 'ok' : ''}"><i></i><span>${sf.text}</span></div>` : '',
    r.overall ? `<div class="line"><i></i><span>Rated ${r.overall}/5${r.doneness ? ', ' + (r.doneness === 'right' ? 'just right' : r.doneness) : ''}${r.notes ? '. ' + esc(r.notes) : ''}</span></div>` : ''].join('');
  go('view'); requestAnimationFrame(() => drawPast(c));
}
function drawPast(c){
  const cv = $('vwChart'), dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight; if (!W || !H) return;
  cv.width = W * dpr; cv.height = H * dpr; const g = cv.getContext('2d'); g.setTransform(dpr,0,0,dpr,0,0);
  const src = c.samples.filter(x => x.m != null || x.o != null); if (src.length < 2) return;
  const t0 = src[0].t, tEnd = src[src.length-1].t, vals = src.flatMap(x => [x.m, x.o]).filter(v => v != null).concat(c.target);
  const ymax = Math.ceil((Math.max(...vals) + 5) / 25) * 25, L = 2, R = 34, T = 18, B = 16;
  const X = t => L + (t - t0) / Math.max(tEnd - t0, 1) * (W - L - R), Y = v => T + (1 - v / ymax) * (H - T - B);
  g.font = '11px Barlow, system-ui'; g.lineWidth = 1;
  for (let v = 0; v <= ymax; v += ymax > 150 ? 50 : 25){ g.strokeStyle = 'rgba(255,255,255,.06)'; g.beginPath(); g.moveTo(L, Y(v)); g.lineTo(W - R, Y(v)); g.stroke(); g.fillStyle = '#56707f'; g.fillText(v + '°', W - R + 6, Y(v) + 4); }
  g.setLineDash([4,4]); g.strokeStyle = 'rgba(255,196,107,.55)'; g.beginPath(); g.moveTo(L, Y(c.target)); g.lineTo(W - R, Y(c.target)); g.stroke(); g.setLineDash([]);
  const path = k => { g.beginPath(); let on = 0, pt = 0; for (const p of src){ if (p[k] == null || p.t - pt > 300000){ pt = p.t; if (p[k] == null){ on = 0; continue; } on = 0; } pt = p.t; on ? g.lineTo(X(p.t), Y(p[k])) : g.moveTo(X(p.t), Y(p[k])); on = 1; } };
  g.strokeStyle = '#8fc3e6'; g.lineWidth = 1.8; path('o'); g.stroke();
  const mp = src.filter(p => p.m != null), grd = g.createLinearGradient(0, T, 0, H - B); grd.addColorStop(0, 'rgba(255,138,61,.35)'); grd.addColorStop(1, 'rgba(255,138,61,0)');
  g.beginPath(); g.moveTo(X(mp[0].t), Y(0)); for (const p of mp) g.lineTo(X(p.t), Y(p.m)); g.lineTo(X(mp[mp.length-1].t), Y(0)); g.closePath(); g.fillStyle = grd; g.fill();
  g.strokeStyle = '#ff8a3d'; g.lineWidth = 2.4; path('m'); g.stroke();
  for (const e of (c.dialLog || [])){ if (e.t < t0) continue; const x = X(e.t); g.fillStyle = '#8fc3e6'; g.fillRect(x - .5, H - B - 6, 1, 6); g.fillText(e.d + '', x + 2, H - B - 1); }
  const visMin = (tEnd - t0) / 60000, stepMin = [5,10,15,30,60,120].find(v => visMin / v <= 5) || 180;
  g.fillStyle = '#56707f'; g.textAlign = 'center';
  for (let tk = Math.ceil(t0 / (stepMin * 60000)) * stepMin * 60000; tk <= tEnd; tk += stepMin * 60000){ const x = X(tk); if (x < 18 || x > W - R - 18) continue; g.fillRect(x - .5, H - B, 1, 3); g.fillText(fmtTime(new Date(tk)), x, H - 2); }
  g.textAlign = 'left'; g.fillStyle = '#8fc3e6'; g.fillText('oven', L + 2, 11); g.fillStyle = '#ff8a3d'; g.fillText('meat', L + 34, 11);
}
function exportData(){ const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify({version:2, cooks})], {type:'application/json'})); a.download = 'probe-cooks.json'; a.click(); }
function importData(inp){ const f = inp.files[0]; if (!f) return; f.text().then(t => { const ids = new Set(cooks.map(c => c.id)); let n = 0;
  for (const c of (JSON.parse(t).cooks || [])) if (!ids.has(c.id)){ cooks.push(c); n++; } cooks.sort((a,b) => b.start - a.start); LS.set('gp_cooks', cooks); renderHistory(); showAlarm(`Imported ${n} cooks.`, false); }).catch(() => showAlarm('That file could not be read.', false)); }

// ---------- Insights: monitor, measure, evaluate, improve ----------
let insGroup = 'All', insX = 'avgOven', insY = 'overall';
const NUMS = {avgOven:'Oven air (avg °C)', minutes:'Cook time (min)', pulledAt:'Out at (°C)', peak:'Peak inside (°C)', carry:'Rise after out (°C)', danger:'Minutes at 5 to 60°C', weight:'Weight (g)', rest:'Rest (min)'};
const SCORES = {overall:'Overall', juicy:'Juiciness', crust:'Skin or crust'};
const METHOD_COL = {blast:'#ff8a3d', blastslow:'#ff5f3d', lowcrisp:'#ffc46b', reverse:'#e8735a', slow:'#b48cff', crackling:'#ff6b9a', classic:'#8fc3e6'};
function rows(){
  return cooks.filter(c => c.summary && (insGroup === 'All' || cutById(c.cut).g === insGroup)).map(c => ({
    c, t:c.start, cut:c.cutName, group:cutById(c.cut).g, method:c.method || 'classic', weight:c.weight || null,
    avgOven:c.summary.avgOven, minutes:c.summary.minutes, pulledAt:c.pulledAt, peak:c.summary.maxMeat ?? null, carry:c.carry?.gain ?? null, finish:c.finish && c.finish !== 'pan' ? FINISH[c.finish] : null, danger:Math.round(dangerMin(c)), rest:c.review?.rest ?? null,
    plan:c.planMins, brand:c.prep?.brand || null, product:c.prep?.product || null, brine:c.prep?.brine || null, season:c.prep?.season || null, dried:c.prep ? (c.prep.dried ? 'Skin dried' : 'Not dried') : null,
    overall:c.review?.overall ?? null, juicy:c.review?.juicy ?? null, crust:c.review?.crust ?? null, doneness:c.review?.doneness ?? null, notes:c.review?.notes || ''}));
}
function pearson(xs, ys){ const n = xs.length, mx = avg(xs), my = avg(ys); let a = 0, b = 0, d = 0; for (let i = 0; i < n; i++){ a += (xs[i]-mx)*(ys[i]-my); b += (xs[i]-mx)**2; d += (ys[i]-my)**2; } return b && d ? a / Math.sqrt(b * d) : 0; }
function findings(R){
  const out = [], rv = R.filter(r => r.overall != null);
  if (rv.length < 3) return out;
  const FACT = {method:'Method', finish:'Finish', brand:'Bought from', brine:'Prep', season:'Seasoning', product:'Product', dried:'Skin'};
  for (const [f, lab] of Object.entries(FACT)){
    const g = {}; for (const r of rv) if (r[f]) (g[r[f]] = g[r[f]] || []).push(r.overall);
    const lv = Object.entries(g).filter(([, v]) => v.length >= 2); if (lv.length < 2) continue;
    lv.sort((a, b) => avg(b[1]) - avg(a[1])); const [bk, bv] = lv[0], [wk, wv] = lv[lv.length-1], diff = avg(bv) - avg(wv);
    if (diff >= .5) out.push({w: diff, text:`<b>${esc(f === 'method' ? METHODS[bk].n : bk)}</b> scores ${avg(bv).toFixed(1)} overall vs ${avg(wv).toFixed(1)} for ${esc(f === 'method' ? METHODS[wk].n : wk)} (${bv.length} vs ${wv.length} cooks).`, n: bv.length + wv.length});
  }
  for (const [x, xl] of Object.entries(NUMS)) for (const [y, yl] of Object.entries(SCORES)){
    const p = R.filter(r => r[x] != null && r[y] != null); if (p.length < 5) continue;
    const r = pearson(p.map(q => q[x]), p.map(q => q[y]));
    if (Math.abs(r) >= .5) out.push({w: Math.abs(r) * 1.2, text:`${r > 0 ? 'Higher' : 'Lower'} ${xl.replace(/ \(.*\)/, '').toLowerCase()} goes with better ${yl.toLowerCase()} (r = ${r.toFixed(2)}, ${p.length} cooks).`, n: p.length});
  }
  const pl = R.filter(r => r.plan && r.minutes); if (pl.length >= 3){
    const err = pl.map(r => Math.abs(r.minutes - r.plan)), half = Math.floor(pl.length / 2);
    out.push({w:.4, text:`Plans are landing within a median ${Math.round(median(err))} minutes of the actual cook time${pl.length >= 6 ? `, ${median(err.slice(0, half)) < median(err.slice(half)) ? 'improving' : 'not yet improving'} over time` : ''}.`, n: pl.length});
  }
  return out.sort((a, b) => b.w - a.w).slice(0, 5);
}
function renderInsights(){
  const all = rows(), groups = ['All', ...new Set(cooks.filter(c => c.summary).map(c => cutById(c.cut).g))];
  $('insGroup').innerHTML = groups.map(g => `<button class="${g === insGroup ? 'on' : ''}" onclick="insGroup='${g}';renderInsights()">${g}</button>`).join('');
  const R = all, rv = R.filter(r => r.overall != null);
  if (!R.length){ $('insBody').innerHTML = '<div class="note">Finish and review a few cooks, and this page shows what works: by method, product, prep and oven settings.</div>'; return; }
  const first = rv.slice().sort((a, b) => a.t - b.t), f3 = first.slice(0, 3), l3 = first.slice(-3);
  const pl = R.filter(r => r.plan && r.minutes);
  const k = [
    ['Cooks', R.length, `${rv.length} reviewed`],
    ['Avg score', rv.length ? avg(rv.map(r => r.overall)).toFixed(1) : '-', rv.length >= 6 ? `last 3: ${avg(l3.map(r => r.overall)).toFixed(1)} vs first 3: ${avg(f3.map(r => r.overall)).toFixed(1)}` : 'out of 5'],
    ['Plan accuracy', pl.length ? '±' + Math.round(median(pl.map(r => Math.abs(r.minutes - r.plan)))) + 'm' : '-', 'median miss']];
  const F = findings(R);
  const facts = ['method', 'brand', 'brine', 'season'].map(f => {
    const g = {}; for (const r of rv) if (r[f]) (g[r[f]] = g[r[f]] || []).push(r.overall);
    const e = Object.entries(g).sort((a, b) => avg(b[1]) - avg(a[1])); if (!e.length) return '';
    return `<div class="fac"><h3>${{method:'By method', brand:'By where we bought it', brine:'By prep', season:'By seasoning'}[f]}</h3>${e.map(([k, v]) =>
      `<div class="fb"><span>${esc(f === 'method' ? METHODS[k].n : k)}</span><i><b style="width:${avg(v) / 5 * 100}%;background:${f === 'method' ? METHOD_COL[k] : 'var(--ember)'}"></b></i><em>${avg(v).toFixed(1)}<small> n=${v.length}</small></em></div>`).join('')}</div>`;
  }).join('');
  $('insBody').innerHTML = `
    <div class="kpis">${k.map(([a, b, c]) => `<div class="glass"><small>${a}</small><b>${b}</b><em>${c}</em></div>`).join('')}</div>
    <div class="glass card"><h3>What's working</h3>${F.length ? F.map(f => `<div class="line ok"><i></i><span>${f.text}${f.n < 8 ? ' <small class="note">Early signal.</small>' : ''}</span></div>`).join('') + '<div class="note">Patterns, not proof: factors overlap (for example, most dry-brined cooks may also be blasted). Change one thing at a time to confirm.</div>' : '<div class="note">Review at least 3 cooks to see patterns. Differences need 2 or more cooks on each side.</div>'}</div>
    <div class="glass card"><h3>What drives the result</h3>
      <div class="row"><select onchange="insX=this.value;renderInsights()">${Object.entries(NUMS).map(([k, v]) => `<option value="${k}" ${k === insX ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <select onchange="insY=this.value;renderInsights()">${Object.entries(SCORES).map(([k, v]) => `<option value="${k}" ${k === insY ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
      <div class="ichart"><canvas id="bubble"></canvas></div>
      <div class="legend">${[...new Set(R.map(r => r.method))].map(m => `<span><i style="background:${METHOD_COL[m]}"></i>${METHODS[m].n}</span>`).join('')}<span class="note">bubble size = weight</span></div></div>
    <div class="glass card"><h3>Score over time</h3><div class="ichart" style="height:150px"><canvas id="trend"></canvas></div></div>
    <div class="glass card">${facts || '<div class="note">Add product and prep details when you start a cook to compare them here.</div>'}</div>
    <button class="ghost" onclick="exportCSV()">Export data for deeper analysis (CSV)</button>`;
  requestAnimationFrame(() => { drawBubble(R); drawTrend(rv); });
}
function setupCanvas(id){ const cv = $(id), dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight; cv.width = W * dpr; cv.height = H * dpr; const g = cv.getContext('2d'); g.setTransform(dpr,0,0,dpr,0,0); g.font = '11px Barlow, system-ui'; return {g, W, H}; }
function drawBubble(R){
  const {g, W, H} = setupCanvas('bubble'), P = R.filter(r => r[insX] != null && r[insY] != null);
  if (P.length < 2){ g.fillStyle = '#7f97a8'; g.fillText('Needs at least 2 reviewed cooks with this measure.', 8, 20); return; }
  const xs = P.map(r => r[insX]), x0 = Math.min(...xs), x1 = Math.max(...xs), pad = (x1 - x0) * .1 || 5;
  const L = 28, B = 22, T = 10, Rr = 10, X = v => L + (v - x0 + pad) / (x1 - x0 + 2 * pad) * (W - L - Rr), Y = v => T + (5.5 - v) / 5 * (H - T - B);
  g.strokeStyle = 'rgba(255,255,255,.06)'; g.fillStyle = '#56707f';
  for (let v = 1; v <= 5; v++){ g.beginPath(); g.moveTo(L, Y(v)); g.lineTo(W - Rr, Y(v)); g.stroke(); g.fillText(v, 8, Y(v) + 4); }
  g.textAlign = 'center'; for (let i = 0; i <= 4; i++){ const v = x0 - pad + (x1 - x0 + 2 * pad) * i / 4; g.fillText(Math.round(v), X(v), H - 6); } g.textAlign = 'left';
  const ws = P.map(r => r.weight || 0), wmax = Math.max(...ws, 1);
  for (const r of P){ const rad = 5 + 11 * Math.sqrt((r.weight || wmax * .3) / wmax), col = METHOD_COL[r.method];
    g.globalAlpha = .55; g.fillStyle = col; g.beginPath(); g.arc(X(r[insX]), Y(r[insY]), rad, 0, 7); g.fill(); g.globalAlpha = 1; g.strokeStyle = col; g.stroke(); }
  if (P.length >= 4){ const r = pearson(xs, P.map(q => q[insY])); g.fillStyle = '#ffc46b'; g.textAlign = 'right'; g.fillText(`r = ${r.toFixed(2)}`, W - Rr, T + 8); g.textAlign = 'left'; }
}
function drawTrend(rv){
  const {g, W, H} = setupCanvas('trend'), P = rv.slice().sort((a, b) => a.t - b.t);
  if (P.length < 2){ g.fillStyle = '#7f97a8'; g.fillText('Needs at least 2 reviewed cooks.', 8, 20); return; }
  const L = 20, B = 18, T = 8, Rr = 8, X = i => L + i / (P.length - 1) * (W - L - Rr), Y = v => T + (5.5 - v) / 5 * (H - T - B);
  g.strokeStyle = 'rgba(255,255,255,.06)'; g.fillStyle = '#56707f';
  for (let v = 1; v <= 5; v += 2){ g.beginPath(); g.moveTo(L, Y(v)); g.lineTo(W - Rr, Y(v)); g.stroke(); g.fillText(v, 4, Y(v) + 4); }
  // rolling average of 3
  g.strokeStyle = '#ffc46b'; g.lineWidth = 2; g.beginPath();
  P.forEach((r, i) => { const w = P.slice(Math.max(0, i - 2), i + 1).map(q => q.overall), v = avg(w); i ? g.lineTo(X(i), Y(v)) : g.moveTo(X(i), Y(v)); }); g.stroke();
  for (let i = 0; i < P.length; i++){ g.fillStyle = METHOD_COL[P[i].method]; g.beginPath(); g.arc(X(i), Y(P[i].overall), 3.5, 0, 7); g.fill(); }
  g.fillStyle = '#56707f'; g.fillText(new Date(P[0].t).toLocaleDateString('en-AU', {day:'numeric', month:'short'}), L, H - 3);
  g.textAlign = 'right'; g.fillText(new Date(P[P.length-1].t).toLocaleDateString('en-AU', {day:'numeric', month:'short'}), W - Rr, H - 3); g.textAlign = 'left';
  g.fillStyle = '#ffc46b'; g.fillText('3-cook average', L + 4, T + 8);
}
function exportCSV(){
  const R = rows(), cols = ['date','cut','method','finish','weight','brand','product','brine','season','dried','avgOven','minutes','plan','pulledAt','peak','carry','danger','rest','doneness','juicy','crust','overall','notes'];
  const q = v => v == null ? '' : /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v);
  const csv = [cols.join(','), ...R.map(r => cols.map(k => q(k === 'date' ? new Date(r.t).toISOString().slice(0, 16).replace('T', ' ') : k === 'method' ? METHODS[r.method].n : r[k])).join(','))].join('\n');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], {type:'text/csv'})); a.download = 'probe-cooks.csv'; a.click();
}

// ---------- Navigation / settings ----------
function go(p){
  page = p;
  const panel = p === 'cook' ? (cook ? 'live' : 'plan') : p;
  for (const id of ['plan','live','review','history','view','insights','settings']) $('p-' + id).classList.toggle('hide', id !== panel);
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.p === (p === 'review' || p === 'view' ? 'history' : p)));
  $('title').textContent = {plan:'Plan the cook', live:'Cooking', review:'How did it go?', history:'History', view:'Past cook', insights:'Insights', settings:'Settings'}[panel];
  if (panel === 'insights') renderInsights();
  if (panel === 'history') renderHistory();
  if (panel === 'settings') $('ovenModel').textContent = ovenModelText();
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
    b.onclick = () => { draft.whenH = +b.dataset.h; document.querySelectorAll('#segWhen button').forEach(x => x.classList.toggle('on', x === b));
      $('inEat').classList.toggle('hide', draft.whenH !== 0); if (draft.whenH === 0 && !$('inEat').value) $('inEat').value = hhmm(new Date(Date.now() + 3 * 3600000)); plan(); };
  });
  $('inEat').classList.toggle('hide', draft.whenH !== 0);
  $('calMeat').value = settings.calMeat; $('calOven').value = settings.calOven; $('setEarly').value = settings.early; $('setDanger').value = settings.dangerHrs;
  if (cook){ splitStale(); liveBuf = cook.samples.slice(-400); }
  document.querySelectorAll('#rng button').forEach(b => b.classList.toggle('on', +b.dataset.r === chartRange));
  renderDone();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  addEventListener('resize', () => cook && render());
  setInterval(() => { if (page === 'cook' && !cook) plan(); }, 60000);
  go('cook');
})();
