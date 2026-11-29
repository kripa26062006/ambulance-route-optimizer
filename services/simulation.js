// The simulation engine: the "brain" of the project.
//
// One emergency at a time goes through these phases:
//   dispatched -> to_patient -> picked_up -> to_hospital -> arrived
//
// While the ambulance drives, every few seconds the engine:
//   1. asks the routing service for fresh routes from the ambulance's CURRENT position
//   2. applies simulated traffic to every route to get a real ETA
//   3. switches to a better route automatically if it saves enough time
//      (threshold + cooldown stop it from flip-flopping between routes)
const fs = require('fs');
const path = require('path');
const geo = require('./geo');
const traffic = require('./traffic');
const dispatch = require('./dispatch');
const routing = require('../routes/routing');

const TICK_MS = 500; // how often the ambulance moves (real time)
const REROUTE_CHECK_MS = 5000; // how often we look for a better route (real time)
const COOLDOWN_MS = 12000; // min time between two automatic route switches
const MIN_SAVING_SEC = 30; // only switch if it saves at least this much...
const MIN_SAVING_PCT = 0.1; // ...or 10% of the remaining time, whichever is bigger
const MAX_THRESHOLD_SEC = 90; // but never ask for more than 90 seconds of saving
const PICKUP_PAUSE_MS = 2500;
const BOUNDS = { latMin: 12.7, latMax: 13.3, lngMin: 77.3, lngMax: 77.9 }; // Bengaluru area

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

const hospitals = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/hospitals.json'), 'utf8'));
const ambulanceSeed = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/ambulances.json'), 'utf8'));

let ambulances = freshFleet();
let requests = [];
let emergency = null;
let active = null; // the ambulance handling the current emergency
let leg = null; // the leg of the trip currently being driven
let speed = Number(process.env.SIM_SPEED) || 10; // simulation speed multiplier
let events = [];
let eventSeq = 0;
let emSeq = 0;
let legSeq = 0;
let dirty = true;
let rerouting = false;
let forceNext = false;
let pickupTimer = null;
let listeners = [];

function freshFleet() {
  return ambulanceSeed.map((a) => ({ ...a, status: 'Available', pos: [a.lat, a.lng] }));
}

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

function activeRoute() {
  return leg.routes.find((r) => r.id === leg.activeId);
}

function position() {
  const r = activeRoute();
  return geo.pointAtDistance(r.coords, r.cum, leg.travelled);
}

// Gives the routes ids and labels (Fastest / Shorter / Low Traffic)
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
  // each label is used at most once: Low Traffic first, then the shortest of the rest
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

function pubEm(e) {
  return {
    id: e.id,
    type: e.type,
    priority: e.priority,
    specialty: e.specialty,
    lat: e.lat,
    lng: e.lng,
    address: e.address,
    reportedAt: e.reportedAt,
    phase: e.phase,
    maxPrice: e.maxPrice,
    ambulanceId: e.ambulanceId,
    ambulanceName: e.ambulanceName,
    hospitalId: e.hospital ? e.hospital.id : null,
    hospitalName: e.hospital ? e.hospital.name : null,
    budgetRelaxed: e.budgetRelaxed,
  };
}

function tickData() {
  if (!active || !emergency) return { ambulance: null };
  const out = {
    ambulance: { id: active.id, name: active.name, pos: active.pos, status: active.status, phase: emergency.phase },
    eta: null,
    remainingDistance: null,
    next: null,
    progress: 0,
    legKind: null,
  };
  if (leg) {
    const r = activeRoute();
    const idx = geo.pointAtDistance(r.coords, r.cum, leg.travelled).idx;
    out.eta = traffic.routeEta(r, idx);
    out.remainingDistance = (r.total - leg.travelled) * r.scale;
    out.next = nextStep(r, leg.travelled * r.scale);
    out.progress = leg.travelled / r.total;
    out.legKind = leg.kind;
  }
  return out;
}

function fullSnapshot() {
  return {
    type: 'full',
    speed,
    hospitals,
    ambulances: ambulances.map((a) => ({ id: a.id, name: a.name, type: a.type, status: a.status, pos: a.pos })),
    zones: traffic.getZones(),
    emergency: emergency ? pubEm(emergency) : null,
    ranked: emergency ? emergency.ranked : [],
    leg: leg
      ? { id: leg.id, kind: leg.kind, target: leg.target, activeId: leg.activeId, routes: leg.routes.map(pubRoute) }
      : null,
    events,
    requests: requests.map(pubEm),
    live: tickData(),
  };
}

function emit(msg) {
  listeners.forEach((fn) => fn(msg));
}

function flush() {
  if (dirty) {
    dirty = false;
    emit(fullSnapshot());
  } else if (active) {
    emit({ type: 'tick', speed, live: tickData() });
  }
}

// ---------- the trip ----------
async function startLeg(kind, target) {
  const id = ++legSeq;
  const raws = await routing.getRoutes(active.pos, target);
  const routes = finalize(raws.map(routing.prepare).sort((a, b) => a.eta - b.eta).slice(0, 3));
  leg = { id, kind, target, routes, activeId: routes[0].id, travelled: 0, lastSwitchAt: 0 };
  dirty = true;
}

function onArrive() {
  const kind = leg.kind;
  active.pos = [...leg.target];
  const emId = emergency.id;
  leg = null;

  if (kind === 'pickup') {
    emergency.phase = 'picked_up';
    active.status = 'Patient on board';
    addEvent('success', `Patient picked up by ${active.name}. Heading to ${emergency.hospital.name}.`);
    pickupTimer = setTimeout(async () => {
      if (!emergency || emergency.id !== emId) return;
      emergency.phase = 'to_hospital';
      active.status = 'En route to hospital';
      const h = emergency.hospital;
      await startLeg('hospital', [h.lat, h.lng]);
      addEvent('info', `Driving to ${h.name}.`);
    }, PICKUP_PAUSE_MS);
  } else {
    emergency.phase = 'arrived';
    const amb = active;
    amb.status = 'Available';
    active = null;
    addEvent('success', `${amb.name} reached ${emergency.hospital.name}. Patient handed over.`);
  }
  dirty = true;
}

function tick() {
  if (leg && active) {
    const r = activeRoute();
    const here = geo.pointAtDistance(r.coords, r.cum, leg.travelled).pos;
    const slow = traffic.multiplierAt(here); // the ambulance really slows down inside a jam
    const v = r.total / r.duration / slow; // metres/second along the route
    leg.travelled = Math.min(r.total, leg.travelled + v * (TICK_MS / 1000) * speed);
    active.pos = geo.pointAtDistance(r.coords, r.cum, leg.travelled).pos;
    if (leg.travelled >= r.total - 2) onArrive();
  }
  flush();
}

// Looks for a better route from where the ambulance is right now
async function checkReroute(force = false) {
  if (!leg || !active) return;
  if (rerouting) {
    if (force) forceNext = true;
    return;
  }
  rerouting = true;
  const legId = leg.id;
  try {
    const cur = activeRoute();
    const travelled = leg.travelled;
    const { pos, idx } = geo.pointAtDistance(cur.coords, cur.cum, travelled);

    const raws = await routing.getRoutes(pos, leg.target);
    if (!leg || leg.id !== legId) return; // trip changed while we were waiting

    const fresh = raws.map(routing.prepare);

    // Which fresh route is "the same road" as the one we are driving on?
    let stay = null;
    let bestOverlap = 0;
    for (const f of fresh) {
      const o = similarity(f, cur, idx);
      if (o > bestOverlap) {
        bestOverlap = o;
        stay = f;
      }
    }
    if (!stay || bestOverlap < 0.6) {
      stay = routing.prepare(sliceRoute(cur, idx, pos, travelled));
      fresh.push(stay);
    }

    const sorted = [...fresh].sort((a, b) => a.eta - b.eta);
    const best = sorted[0];
    const saving = stay.eta - best.eta;
    const threshold = Math.min(MAX_THRESHOLD_SEC, Math.max(MIN_SAVING_SEC, MIN_SAVING_PCT * stay.eta));
    const cooledDown = Date.now() - leg.lastSwitchAt > COOLDOWN_MS;
    const doForce = force || forceNext;
    forceNext = false;

    let chosen = stay;
    let switched = false;
    if (best !== stay && saving > threshold && (doForce || cooledDown)) {
      chosen = best;
      switched = true;
    }

    let top = sorted.slice(0, 3);
    if (!top.includes(chosen)) top[top.length - 1] = chosen;
    finalize(top);

    leg.routes = top;
    leg.activeId = chosen.id;
    leg.travelled = 0; // new routes start at the ambulance's current position
    if (switched) {
      leg.lastSwitchAt = Date.now();
      addEvent('reroute', `Rerouted ${chosen.via.replace(/^Via/, 'via')}. Saves ${fmtDur(saving)}.`);
    }
    dirty = true;
  } catch (err) {
    console.warn('[reroute] check failed:', err.message);
  } finally {
    rerouting = false;
  }
}

// ---------- actions used by the API ----------
async function createEmergency(input) {
  if (emergency && emergency.phase !== 'arrived') {
    throw httpError(409, 'An emergency is already in progress. Wait for it to finish or press Reset.');
  }
  const { lat, lng } = input;
  const type = TYPE_TO_SPECIALTY[input.type] ? input.type : 'other';
  const priority = ['critical', 'serious', 'minor'].includes(input.priority) ? input.priority : 'serious';
  const specialty = input.specialty && input.specialty !== 'auto' ? input.specialty : TYPE_TO_SPECIALTY[type];
  const maxPrice = Number(input.maxPrice) > 0 ? Number(input.maxPrice) : null;

  const amb = dispatch.pickAmbulance(ambulances, [lat, lng]);
  if (!amb) throw httpError(409, 'No ambulance is available right now.');

  const [{ ranked, budgetRelaxed }, address] = await Promise.all([
    dispatch.rankHospitals({ hospitals, from: [lat, lng], need: specialty, priority, maxPrice }),
    routing.reverseGeocode(lat, lng),
  ]);

  if (emergency && emergency.phase !== 'arrived') throw httpError(409, 'Another emergency was just created.');

  emergency = {
    id: 'EMG-' + String(1000 + ++emSeq),
    type,
    priority,
    specialty,
    lat,
    lng,
    maxPrice,
    address: address || `Lat ${lat.toFixed(4)}, Lng ${lng.toFixed(4)}`,
    reportedAt: new Date().toISOString(),
    phase: 'dispatched',
    ambulanceId: amb.id,
    ambulanceName: amb.name,
    ranked,
    hospital: ranked[0],
    budgetRelaxed,
  };
  requests.unshift(emergency);
  requests = requests.slice(0, 50);

  active = amb;
  amb.status = 'Dispatched';
  addEvent('info', `${emergency.id}: ${amb.name} dispatched (${priority} ${type} case).`);
  addEvent(
    'info',
    `Best hospital: ${ranked[0].name} (score ${ranked[0].score}). ${ranked[0].why}`
  );
  if (budgetRelaxed) addEvent('warn', 'No hospital fits the budget, so all hospitals were considered.');

  await startLeg('pickup', [lat, lng]);
  emergency.phase = 'to_patient';
  amb.status = 'En route to patient';
  dirty = true;
  return pubEm(emergency);
}

// Puts a heavy traffic jam ahead of the ambulance on its current route
async function addJam() {
  if (!leg || !active) throw httpError(409, 'Start an emergency first, then add a traffic jam.');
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

function reset() {
  clearTimeout(pickupTimer);
  if (emergency && emergency.phase !== 'arrived') emergency.phase = 'cancelled';
  emergency = null;
  active = null;
  leg = null;
  ambulances = freshFleet();
  traffic.clearJams();
  addEvent('info', 'Simulation reset.');
}

function validateLocation(lat, lng) {
  if (typeof lat !== 'number' || typeof lng !== 'number' || Number.isNaN(lat) || Number.isNaN(lng)) {
    throw httpError(400, 'lat and lng must be numbers.');
  }
  if (lat < BOUNDS.latMin || lat > BOUNDS.latMax || lng < BOUNDS.lngMin || lng > BOUNDS.lngMax) {
    throw httpError(400, 'Please pick a location inside Bengaluru.');
  }
}

function start() {
  setInterval(tick, TICK_MS);
  setInterval(() => checkReroute(false), REROUTE_CHECK_MS);
}

module.exports = {
  start,
  onUpdate: (fn) => listeners.push(fn),
  fullSnapshot,
  createEmergency,
  addJam,
  clearJams,
  setSpeed,
  reset,
  validateLocation,
  hospitals,
  getAmbulances: () => ambulances,
  getRequests: () => requests.map(pubEm),
};
