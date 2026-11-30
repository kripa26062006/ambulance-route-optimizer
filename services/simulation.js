// The trip engine: the "brain" of the project, built around ONE ambulance and its driver.
//
// A trip goes through these phases:
//   planning -> to_patient -> at_patient -> to_hospital -> arrived      (or cancelled)
//
// While the ambulance drives, every few seconds the engine:
//   1. asks the routing service for fresh routes from the ambulance's CURRENT position
//   2. applies traffic to every route to get a real ETA
//   3. switches to a better route automatically if it saves enough time
//      (a threshold + cooldown stop it from flip-flopping between routes)
// Every 20 seconds it also re-ranks all hospitals. That is only a SUGGESTION:
// the driver's own hospital choice is never changed behind their back.
//
// Two modes:
//   live - the position comes from the phone/laptop GPS (browser -> WebSocket)
//   demo - the engine moves the ambulance itself so it can be shown without driving
const geo = require('./geo');
const traffic = require('./traffic');
const dispatch = require('./dispatch');
const hospitalSvc = require('./hospitals');
const routing = require('../routes/routing');

const TICK_MS = 500; // how often the ambulance moves / data is pushed (real time)
const REROUTE_CHECK_MS = 5000; // how often we look for a better route
const RERANK_MS = 20000; // how often hospitals are re-ranked
const TRAFFIC_MS = 20000; // how often demo mode may create random congestion
const COOLDOWN_MS = 12000; // min time between two automatic route switches
const MIN_SAVING_SEC = 30; // only switch if it saves at least this much...
const MIN_SAVING_PCT = 0.1; // ...or 10% of the remaining time, whichever is bigger
const MAX_THRESHOLD_SEC = 90; // but never ask for more than 90 seconds of saving
const OFF_ROUTE_M = 60; // further than this from the route = off route
const ARRIVE_M = 40; // closer than this to the destination = arrived
const GPS_STALE_MS = 15000;
const PICKUP_PAUSE_MS = 2500; // demo mode: pause at the patient
const DEFAULT_POS = [12.9716, 77.5946]; // Bengaluru centre, used until the first GPS fix

const TYPE_TO_SPECIALTY = {
  cardiac: 'cardiac',
  accident: 'trauma',
  stroke: 'neuro',
  pregnancy: 'maternity',
  child: 'pediatric',
  burns: 'burns',
  breathing: 'general',
  other: 'general',
};

const MOVING = ['to_patient', 'at_patient', 'to_hospital'];

// ---------- state ----------
let mode = 'demo';
let speed = Number(process.env.SIM_SPEED) || 10; // demo speed multiplier
let autoTraffic = true;
const amb = { id: 'A-127', name: 'Ambulance A-127', pos: [...DEFAULT_POS], hasFix: false, gpsAt: 0, accuracy: null, speedKmh: null };
let hospitals = [];
let hospInfo = { source: 'sample', warning: null, center: null };
let hospVersion = 0;
let sentHospVersion = -1;
let loadingHosp = false;
let trip = null;
let leg = null;
let history = [];
let events = [];
let eventSeq = 0;
let tripSeq = 0;
let legSeq = 0;
let dirty = true;
let rerouting = false;
let reranking = false;
let forceNext = false;
let listeners = [];

// ---------- helpers ----------
function fmtDur(sec) {
  const s = Math.round(sec);
  if (s < 60) return `${s} sec`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r ? `${m} min ${r} sec` : `${m} min`;
}

function addEvent(level, text) {
  events.unshift({ id: ++eventSeq, level, text, at: Date.now() });
  events = events.slice(0, 40);
  dirty = true;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function checkLatLng(lat, lng) {
  if (typeof lat !== 'number' || typeof lng !== 'number' || Number.isNaN(lat) || Number.isNaN(lng)) {
    throw httpError(400, 'lat and lng must be numbers.');
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) throw httpError(400, 'That location is not on Earth.');
}

const activeRoute = () => leg && leg.routes.find((r) => r.id === leg.activeId);

function setPos(pos) {
  if (trip && MOVING.includes(trip.phase)) {
    const d = geo.haversine(amb.pos, pos);
    if (d < 500) trip.distanceM += d;
  }
  amb.pos = pos;
}

// Gives the routes ids and labels (Fastest / Low Traffic / Shorter / Alternate)
function finalize(list) {
  list.sort((a, b) => a.eta - b.eta);
  list.forEach((r, i) => (r.id = 'r' + (i + 1)));
  const fastest = list[0];
  fastest.label = 'Fastest Route';
  const rest = list.slice(1);
  let lowIdx = -1;
  if (rest.length) {
    let min = Infinity;
    rest.forEach((r, i) => {
      if (r.trafficDelay < min) {
        min = r.trafficDelay;
        lowIdx = i;
      }
    });
    if (!(rest[lowIdx].trafficDelay < fastest.trafficDelay)) lowIdx = -1;
  }
  let shortIdx = -1;
  rest.forEach((r, i) => {
    if (i === lowIdx || r.distance >= fastest.distance) return;
    if (shortIdx === -1 || r.distance < rest[shortIdx].distance) shortIdx = i;
  });
  rest.forEach((r, i) => {
    r.label = i === lowIdx ? 'Low Traffic Route' : i === shortIdx ? 'Shorter Route' : 'Alternate Route';
  });
  return list;
}

// The part of the current route that is still ahead, as a route of its own
function sliceRoute(cur, idx, pos, travelled) {
  const along = travelled * cur.scale;
  const distance = Math.max(1, (cur.total - travelled) * cur.scale);
  const firstIdx = cur.stepStarts.findIndex((s) => s > along + 1);
  const rest = firstIdx === -1 ? [] : cur.steps.slice(firstIdx);
  const head = {
    text: 'Continue on current route',
    name: '',
    distance: firstIdx === -1 ? distance : cur.stepStarts[firstIdx] - along,
    duration: 0,
  };
  return {
    coords: [pos, ...cur.coords.slice(idx + 1)],
    distance,
    duration: cur.duration * (distance / cur.distance),
    steps: [head, ...rest],
    via: cur.via,
    source: cur.source,
    variant: cur.variant,
  };
}

function similarity(fresh, cur, idx) {
  if (fresh.source === 'simulated' && cur.source === 'simulated') {
    return fresh.variant === cur.variant ? 1 : 0;
  }
  return geo.overlap(fresh.coords, cur.coords, idx, 60);
}

function nextStep(route, alongMeters) {
  const steps = route.steps || [];
  for (let i = 0; i < steps.length; i++) {
    if (route.stepStarts[i] > alongMeters + 1) {
      return { text: steps[i].text, distance: route.stepStarts[i] - alongMeters };
    }
  }
  return { text: 'Arrive at destination', distance: Math.max(0, route.distance - alongMeters) };
}

// ---------- public views (what the browser receives) ----------
const round5 = (c) => [Math.round(c[0] * 1e5) / 1e5, Math.round(c[1] * 1e5) / 1e5];

function pubRoute(r) {
  return {
    id: r.id,
    label: r.label,
    via: r.via,
    distance: r.distance,
    duration: r.duration,
    eta: r.eta,
    trafficDelay: r.trafficDelay,
    source: r.source,
    coords: r.coords.map(round5),
  };
}

function pubTrip(t) {
  if (!t) return null;
  return {
    id: t.id,
    phase: t.phase,
    type: t.type,
    priority: t.priority,
    specialty: t.specialty,
    maxPrice: t.maxPrice,
    patient: t.patient,
    onBoard: t.onBoard,
    hospitalId: t.hospital ? t.hospital.id : null,
    hospitalName: t.hospital ? t.hospital.name : null,
    hospital: t.hospital,
    suggestedId: t.suggestedId,
    manual: t.manual,
    budgetRelaxed: t.budgetRelaxed,
    startedAt: t.startedAt,
    endedAt: t.endedAt || null,
    reroutes: t.reroutes,
    hospitalChanges: t.hospitalChanges,
    distanceM: Math.round(t.distanceM),
    durationSec: Math.round(t.clockSec),
  };
}

function tickData() {
  const now = Date.now();
  const out = {
    ambulance: {
      id: amb.id,
      name: amb.name,
      pos: amb.pos,
      hasFix: amb.hasFix,
      accuracy: amb.accuracy,
      speedKmh: amb.speedKmh,
      gpsStale: mode === 'live' && (!amb.gpsAt || now - amb.gpsAt > GPS_STALE_MS),
    },
    phase: trip ? trip.phase : null,
    eta: null,
    remainingDistance: null,
    arrivalAt: null,
    next: null,
    progress: 0,
    legKind: null,
    hospitalEta: null,
  };
  if (leg) {
    const r = activeRoute();
    const idx = geo.pointAtDistance(r.coords, r.cum, leg.travelled).idx;
    out.eta = traffic.routeEta(r, idx);
    out.arrivalAt = now + out.eta * 1000;
    out.remainingDistance = (r.total - leg.travelled) * r.scale;
    out.next = nextStep(r, leg.travelled * r.scale);
    out.progress = leg.travelled / r.total;
    out.legKind = leg.kind;
  }
  if (trip && trip.hospital) {
    const e = trip.ranked.find((x) => x.id === trip.hospital.id);
    if (e) out.hospitalEta = e.etaSec;
  }
  return out;
}

function fullSnapshot(withHospitals = true) {
  const snap = {
    type: 'full',
    mode,
    speed,
    autoTraffic,
    zones: traffic.getZones(),
    trip: pubTrip(trip),
    ranked: trip ? trip.ranked : [],
    leg: leg
      ? { id: leg.id, kind: leg.kind, target: leg.target, activeId: leg.activeId, routes: leg.routes.map(pubRoute) }
      : null,
    events,
    trips: history.slice(0, 30),
    hospitalsInfo: { source: hospInfo.source, warning: hospInfo.warning, count: hospitals.length },
    live: tickData(),
  };
  if (withHospitals) snap.hospitals = hospitals;
  return snap;
}

function emit(msg) {
  listeners.forEach((fn) => fn(msg));
}

function flush() {
  if (dirty) {
    dirty = false;
    const withH = hospVersion !== sentHospVersion;
    sentHospVersion = hospVersion;
    emit(fullSnapshot(withH));
  } else {
    emit({ type: 'tick', speed, live: tickData() });
  }
}

// ---------- hospitals ----------
async function loadHospitals(lat, lng) {
  const res = await hospitalSvc.load(lat, lng);
  hospitals = res.list;
  hospInfo = { source: res.source, warning: res.warning, center: [lat, lng] };
  hospVersion++;
  dirty = true;
  return hospitals;
}

// Reloads the list when the ambulance has moved far from where it was loaded
function maybeReloadHospitals() {
  if (loadingHosp) return;
  if (hospInfo.center && geo.haversine(hospInfo.center, amb.pos) < 6000) return;
  loadingHosp = true;
  loadHospitals(amb.pos[0], amb.pos[1])
    .catch((e) => console.warn('[hospitals] reload failed:', e.message))
    .finally(() => (loadingHosp = false));
}

function hospitalById(id) {
  return hospitals.find((h) => h.id === id);
}

// ---------- driving ----------
async function startLeg(kind, target) {
  const id = ++legSeq;
  if (geo.haversine(amb.pos, target) < ARRIVE_M) {
    leg = null;
    onArrive(kind);
    return;
  }
  const raws = await routing.getRoutes(amb.pos, target);
  const routes = finalize(raws.map(routing.prepare).sort((a, b) => a.eta - b.eta).slice(0, 3));
  leg = { id, kind, target, routes, activeId: routes[0].id, travelled: 0, idx: 0, lastSwitchAt: 0, offSince: 0 };
  dirty = true;
}

function finishTrip(outcome) {
  trip.phase = outcome;
  trip.endedAt = Date.now();
  history.unshift({
    ...pubTrip(trip),
    hospital: undefined,
    patientAddress: trip.patient.address,
    hospitalName: trip.hospital ? trip.hospital.name : null,
  });
  history = history.slice(0, 50);
}

function onArrive(kind) {
  if (!trip) return;
  leg = null;
  const tripId = trip.id;
  if (kind === 'pickup') {
    trip.phase = 'at_patient';
    addEvent('success', 'Reached the patient.');
    if (mode === 'demo') {
      setTimeout(() => {
        if (trip && trip.id === tripId && trip.phase === 'at_patient') markPickedUp().catch(() => {});
      }, PICKUP_PAUSE_MS);
    }
  } else {
    finishTrip('arrived');
    addEvent('success', `Reached ${trip.hospital.name}. Patient handed over.`);
  }
  dirty = true;
}

function checkArrival() {
  if (!leg || !trip) return;
  const r = activeRoute();
  const close = geo.haversine(amb.pos, leg.target) <= ARRIVE_M;
  const end = mode === 'demo' && leg.travelled >= r.total - 2;
  if (close || end) {
    if (end) setPos([...leg.target]);
    onArrive(leg.kind);
  }
}

function tick() {
  const now = Date.now();
  if (traffic.purgeExpired()) dirty = true;
  if (trip && MOVING.includes(trip.phase)) {
    trip.clockSec += (TICK_MS / 1000) * (mode === 'demo' ? speed : 1);
  }
  if (leg && trip && mode === 'demo') {
    const r = activeRoute();
    const here = geo.pointAtDistance(r.coords, r.cum, leg.travelled).pos;
    const slow = traffic.multiplierAt(here); // the ambulance really slows down inside a jam
    const v = r.total / r.duration / slow; // metres/second along the route
    leg.travelled = Math.min(r.total, leg.travelled + v * (TICK_MS / 1000) * speed);
    setPos(geo.pointAtDistance(r.coords, r.cum, leg.travelled).pos);
    amb.speedKmh = v * 3.6;
    amb.hasFix = true;
    amb.gpsAt = now;
    checkArrival();
  } else if (mode === 'demo') {
    amb.speedKmh = 0;
  }
  flush();
}

// Looks for a better route from where the ambulance is right now
async function checkReroute(force = false) {
  if (!leg || !trip) return;
  if (rerouting) {
    if (force) forceNext = true;
    return;
  }
  rerouting = true;
  const legId = leg.id;
  try {
    const cur = activeRoute();
    const pos = [...amb.pos];
    const snap = geo.snapToPolyline(cur.coords, cur.cum, pos, leg.idx || 0);
    const offRoute = snap.dist > Math.max(OFF_ROUTE_M, amb.accuracy || 0);

    const raws = await routing.getRoutes(pos, leg.target);
    if (!leg || leg.id !== legId) return; // trip changed while we were waiting

    const fresh = raws.map(routing.prepare);
    const doForce = force || forceNext;
    forceNext = false;

    let stay = null;
    if (!offRoute) {
      // Which fresh route is "the same road" as the one we are driving on?
      let bestOverlap = 0;
      for (const f of fresh) {
        const o = similarity(f, cur, snap.idx);
        if (o > bestOverlap) {
          bestOverlap = o;
          stay = f;
        }
      }
      if (!stay || bestOverlap < 0.6) {
        stay = routing.prepare(sliceRoute(cur, snap.idx, pos, snap.travelled));
        fresh.push(stay);
      }
    }

    const sorted = [...fresh].sort((a, b) => a.eta - b.eta);
    const best = sorted[0];
    let chosen = stay || best;
    let switched = false;
    let saving = 0;
    let reason = '';

    if (offRoute) {
      switched = true;
      chosen = best;
      reason = 'Off route. New route calculated.';
    } else {
      saving = stay.eta - best.eta;
      const threshold = Math.min(MAX_THRESHOLD_SEC, Math.max(MIN_SAVING_SEC, MIN_SAVING_PCT * stay.eta));
      const cooledDown = Date.now() - leg.lastSwitchAt > COOLDOWN_MS;
      if (best !== stay && saving > threshold && (doForce || cooledDown)) {
        chosen = best;
        switched = true;
        reason = `Rerouted ${chosen.via.replace(/^Via/, 'via')}. Saves ${fmtDur(saving)}.`;
      }
    }

    let top = sorted.slice(0, 3);
    if (!top.includes(chosen)) top[top.length - 1] = chosen;
    finalize(top);

    leg.routes = top;
    leg.activeId = chosen.id;
    leg.travelled = 0; // new routes start at the ambulance's current position
    leg.idx = 0;
    leg.offSince = 0;
    if (switched) {
      leg.lastSwitchAt = Date.now();
      if (!offRoute) trip.reroutes++;
      addEvent(offRoute ? 'warn' : 'reroute', reason);
    }
    dirty = true;
  } catch (err) {
    console.warn('[reroute] check failed:', err.message);
  } finally {
    rerouting = false;
  }
}

// Re-ranks the hospitals. Only the SUGGESTION can change, never the driver's choice.
async function reRank() {
  if (reranking || !trip || !['to_patient', 'at_patient', 'to_hospital'].includes(trip.phase)) return;
  reranking = true;
  const tripId = trip.id;
  try {
    const from = trip.phase === 'to_hospital' ? [...amb.pos] : [trip.patient.lat, trip.patient.lng];
    const { ranked } = await dispatch.rankHospitals({
      hospitals,
      from,
      need: trip.specialty,
      priority: trip.priority,
      maxPrice: trip.maxPrice,
    });
    if (!trip || trip.id !== tripId || !ranked.length) return;
    trip.ranked = ranked;
    const top = ranked[0];
    const cur = ranked.find((x) => x.id === trip.suggestedId);
    if (top.id !== trip.suggestedId && (!cur || top.score < cur.score - 2)) {
      trip.suggestedId = top.id;
      if (!trip.hospital || top.id !== trip.hospital.id) {
        const h = hospitalById(top.id);
        if (h) addEvent('info', `${h.name} now looks like the best hospital (${top.why}).`);
      }
    }
    dirty = true;
  } catch (err) {
    console.warn('[rerank] failed:', err.message);
  } finally {
    reranking = false;
  }
}

// Demo mode: random congestion appears (and clears) ahead, so routes really change
function randomTraffic() {
  if (mode !== 'demo' || !autoTraffic || !leg || !trip) return;
  if (traffic.countDynamic() >= 2 || Math.random() < 0.4) return;
  const r = activeRoute();
  const remaining = r.total - leg.travelled;
  if (remaining < 700) return;
  const d = leg.travelled + remaining * (0.25 + Math.random() * 0.45);
  const { pos } = geo.pointAtDistance(r.coords, r.cum, d);
  traffic.addZone({
    lat: pos[0],
    lng: pos[1],
    radius: 300,
    multiplier: 2.6 + Math.random(),
    kind: 'dynamic',
    ttlMs: 45000 + Math.random() * 45000,
  });
  addEvent('warn', 'Congestion building up ahead.');
}

// ---------- actions used by the API ----------
async function planTrip(input) {
  if (trip && MOVING.includes(trip.phase)) {
    throw httpError(409, 'A trip is already in progress. End it first.');
  }
  const onBoard = !!input.onBoard;
  let lat = input.lat;
  let lng = input.lng;
  if (onBoard) [lat, lng] = amb.pos;
  checkLatLng(lat, lng);

  const type = TYPE_TO_SPECIALTY[input.type] ? input.type : 'other';
  const priority = ['critical', 'serious', 'minor'].includes(input.priority) ? input.priority : 'serious';
  const specialty = TYPE_TO_SPECIALTY[type];
  const maxPrice = Number(input.maxPrice) > 0 ? Number(input.maxPrice) : null;

  await loadHospitals(lat, lng);
  if (!hospitals.length) throw httpError(404, 'No hospitals found within 12 km of this location.');

  const [{ ranked, budgetRelaxed }, address] = await Promise.all([
    dispatch.rankHospitals({ hospitals, from: [lat, lng], need: specialty, priority, maxPrice }),
    routing.reverseGeocode(lat, lng),
  ]);
  if (!ranked.length) throw httpError(404, 'No hospitals could be ranked for this location.');
  if (trip && MOVING.includes(trip.phase)) throw httpError(409, 'A trip was just started.');

  const top = hospitalById(ranked[0].id);
  trip = {
    id: 'TRIP-' + String(1000 + ++tripSeq),
    phase: 'planning',
    type,
    priority,
    specialty,
    maxPrice,
    onBoard,
    patient: { lat, lng, address: address || `Lat ${lat.toFixed(4)}, Lng ${lng.toFixed(4)}` },
    ranked,
    hospital: top,
    suggestedId: top.id,
    manual: false,
    budgetRelaxed,
    startedAt: Date.now(),
    reroutes: 0,
    hospitalChanges: 0,
    distanceM: 0,
    clockSec: 0,
  };
  leg = null;
  addEvent('info', `Suggested hospital: ${top.name}. ${ranked[0].why}`);
  if (budgetRelaxed) addEvent('warn', 'No hospital fits the budget, so all hospitals are shown.');
  dirty = true;
  return pubTrip(trip);
}

async function startTrip() {
  if (!trip || trip.phase !== 'planning') throw httpError(409, 'Plan a trip first (choose the patient and a hospital).');
  trip.startedAt = Date.now();
  if (trip.onBoard) {
    trip.phase = 'to_hospital';
    addEvent('info', `Driving to ${trip.hospital.name}.`);
    await startLeg('hospital', [trip.hospital.lat, trip.hospital.lng]);
  } else {
    trip.phase = 'to_patient';
    addEvent('info', 'Heading to the patient.');
    await startLeg('pickup', [trip.patient.lat, trip.patient.lng]);
  }
  dirty = true;
  return pubTrip(trip);
}

// The driver chooses a hospital (before or during the trip)
async function selectHospital(id) {
  if (!trip || !['planning', 'to_patient', 'at_patient', 'to_hospital'].includes(trip.phase)) {
    throw httpError(409, 'There is no trip to change the hospital for.');
  }
  const h = hospitalById(id) || (trip.hospital && trip.hospital.id === id ? trip.hospital : null);
  if (!h) throw httpError(404, 'That hospital was not found.');
  if (trip.hospital && trip.hospital.id === id) return pubTrip(trip);

  trip.hospital = h;
  trip.manual = id !== trip.suggestedId;
  if (trip.phase !== 'planning') trip.hospitalChanges++;
  addEvent('info', `Hospital changed to ${h.name}${trip.manual ? ' (driver choice)' : ''}.`);
  if (trip.phase === 'to_hospital') {
    leg = null;
    await startLeg('hospital', [h.lat, h.lng]);
  }
  dirty = true;
  return pubTrip(trip);
}

async function markPickedUp() {
  if (!trip || !['to_patient', 'at_patient'].includes(trip.phase)) {
    throw httpError(409, 'The ambulance is not on its way to a patient.');
  }
  if (mode === 'demo') setPos([trip.patient.lat, trip.patient.lng]);
  trip.phase = 'to_hospital';
  trip.onBoard = true;
  leg = null;
  addEvent('success', `Patient on board. Heading to ${trip.hospital.name}.`);
  await startLeg('hospital', [trip.hospital.lat, trip.hospital.lng]);
  dirty = true;
  return pubTrip(trip);
}

function markArrived() {
  if (!trip || trip.phase !== 'to_hospital') throw httpError(409, 'The patient is not on board yet.');
  if (mode === 'demo') setPos([trip.hospital.lat, trip.hospital.lng]);
  leg = null;
  finishTrip('arrived');
  addEvent('success', `Reached ${trip.hospital.name}. Patient handed over.`);
  dirty = true;
  return pubTrip(trip);
}

function cancelTrip() {
  if (!trip) throw httpError(409, 'There is no trip to end.');
  if (trip.phase !== 'arrived' && trip.phase !== 'cancelled') {
    finishTrip('cancelled');
    addEvent('info', 'Trip ended.');
  }
  trip = null;
  leg = null;
  dirty = true;
}

// A GPS fix from the driver's device (sent over WebSocket or POST /api/gps)
function updateGps(fix) {
  const { lat, lng } = fix || {};
  checkLatLng(lat, lng);
  if (mode !== 'live') return { ignored: true };
  const accuracy = Number(fix.accuracy);
  amb.accuracy = Number.isFinite(accuracy) ? Math.round(accuracy) : null;
  amb.speedKmh = fix.speed != null && Number.isFinite(Number(fix.speed)) ? Number(fix.speed) * 3.6 : null;
  amb.hasFix = true;
  amb.gpsAt = Date.now();
  setPos([lat, lng]);

  if (leg && trip) {
    const r = activeRoute();
    const snap = geo.snapToPolyline(r.coords, r.cum, amb.pos, leg.idx || 0);
    if (snap.dist <= Math.max(OFF_ROUTE_M, amb.accuracy || 0)) {
      leg.travelled = snap.travelled;
      leg.idx = snap.idx;
      leg.offSince = 0;
    } else {
      // Off the route: if it lasts a few seconds, calculate a new route from here
      if (!leg.offSince) leg.offSince = Date.now();
      if (Date.now() - leg.offSince > 4000 && !rerouting) checkReroute(true);
    }
    checkArrival();
  }
  maybeReloadHospitals();
  return { ok: true };
}

async function setMode(value) {
  if (!['demo', 'live'].includes(value)) throw httpError(400, "Mode must be 'demo' or 'live'.");
  if (value === mode) return;
  mode = value;
  if (mode === 'live') {
    amb.hasFix = false;
    amb.gpsAt = 0;
    addEvent('info', 'Live GPS mode: using your real location.');
  } else {
    addEvent('info', 'Demo mode: the ambulance moves on its own.');
  }
  dirty = true;
}

// Demo mode: drag the ambulance somewhere else (only when no trip is moving)
async function setAmbulancePosition(lat, lng) {
  checkLatLng(lat, lng);
  if (trip && MOVING.includes(trip.phase)) throw httpError(409, 'End the current trip before moving the ambulance.');
  setPos([lat, lng]);
  amb.hasFix = true;
  maybeReloadHospitals();
  dirty = true;
}

// Puts a heavy traffic jam ahead of the ambulance on its current route
async function addJam() {
  if (!leg || !trip) throw httpError(409, 'Start a trip first, then add a traffic jam.');
  const r = activeRoute();
  const remaining = r.total - leg.travelled;
  if (remaining < 400) throw httpError(409, 'The ambulance is too close to its destination for a jam.');
  const d = leg.travelled + Math.max(250, remaining * 0.35);
  const { pos } = geo.pointAtDistance(r.coords, r.cum, d);
  const zone = traffic.addZone({ lat: pos[0], lng: pos[1], radius: 450, multiplier: 4, kind: 'jam' });
  addEvent('warn', 'Heavy traffic jam reported ahead on the current route.');
  await checkReroute(true);
  dirty = true;
  return zone;
}

function clearJams() {
  traffic.clearJams();
  addEvent('info', 'Traffic jams cleared.');
}

function setSpeed(value) {
  const v = Number(value);
  if (!(v >= 1 && v <= 60)) throw httpError(400, 'Speed must be between 1 and 60.');
  speed = v;
  dirty = true;
}

function setAutoTraffic(on) {
  autoTraffic = !!on;
  addEvent('info', `Random traffic ${autoTraffic ? 'on' : 'off'}.`);
}

function reset() {
  if (trip && MOVING.includes(trip.phase)) finishTrip('cancelled');
  trip = null;
  leg = null;
  traffic.clearJams();
  if (mode === 'demo') {
    amb.pos = [...DEFAULT_POS];
    amb.speedKmh = 0;
  }
  addEvent('info', 'Reset.');
}

function start() {
  loadHospitals(amb.pos[0], amb.pos[1]).catch((e) => console.warn('[hospitals] first load failed:', e.message));
  setInterval(tick, TICK_MS);
  setInterval(() => checkReroute(false), REROUTE_CHECK_MS);
  setInterval(() => reRank(), RERANK_MS);
  setInterval(randomTraffic, TRAFFIC_MS);
}

module.exports = {
  start,
  onUpdate: (fn) => listeners.push(fn),
  fullSnapshot,
  planTrip,
  startTrip,
  selectHospital,
  markPickedUp,
  markArrived,
  cancelTrip,
  updateGps,
  setMode,
  setAmbulancePosition,
  addJam,
  clearJams,
  setSpeed,
  setAutoTraffic,
  reset,
  getHospitals: () => hospitals,
  getTrips: () => history,
  checkReroute,
  reRank,
};