// Routing: real road routes from OSRM (free, no API key).
//  - getRoutes(): up to 3 different routes between two points. If OSRM only
//    finds one, extra routes are made by forcing a detour through a side point.
//  - getTable(): travel time to MANY places in one request (used to rank hospitals).
// If OSRM is unreachable (no internet, server down) everything falls back to
// simulated routes so the demo never dies.
const geo = require('../services/geo');
const traffic = require('../services/traffic');

const OSRM_URL = process.env.OSRM_URL || 'https://router.project-osrm.org';
const FORCE_OFFLINE = process.env.OFFLINE_ROUTING === '1';
const CACHE_MS = 4000;
const cache = new Map();
let downUntil = 0; // circuit breaker: skip OSRM for a while after a failure

const isDown = () => FORCE_OFFLINE || Date.now() < downUntil;
function markDown(err) {
  console.warn(`[routing] OSRM unavailable (${err.message}) - using simulated routes for 30s`);
  downUntil = Date.now() + 30000;
}

async function fetchJson(url, ms = 6000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// ---------- OSRM routes ----------
function stepText(s) {
  const m = s.maneuver || {};
  const mod = m.modifier || '';
  const road = s.name ? ` onto ${s.name}` : '';
  const on = s.name ? ` on ${s.name}` : '';
  switch (m.type) {
    case 'depart':
      return `Start${on || ' on the road'}`;
    case 'arrive':
      return 'Arrive at destination';
    case 'turn':
    case 'end of road':
      if (mod === 'uturn') return 'Make a U-turn';
      if (mod === 'straight') return `Continue straight${on}`;
      return `Turn ${mod}${road}`;
    case 'roundabout':
    case 'rotary':
    case 'roundabout turn':
      return `Enter the roundabout${s.name ? ' and exit onto ' + s.name : ''}`;
    case 'fork':
      return `Keep ${mod}${road}`;
    case 'merge':
      return `Merge ${mod}${road}`;
    default:
      return `Continue ${!mod || mod === 'straight' ? 'straight' : mod}${on}`;
  }
}

function viaName(steps) {
  let best = null;
  for (const s of steps) {
    if (s.name && (!best || s.distance > best.distance)) best = s;
  }
  return best ? `Via ${best.name}` : 'Via main road';
}

// One OSRM route -> our format. A route through a via-point has several "legs";
// the instructions at the join of two legs are tidied so it reads as one trip.
function parseRoute(r) {
  const steps = [];
  const nLegs = r.legs.length;
  r.legs.forEach((leg, li) => {
    (leg.steps || []).forEach((s) => {
      const type = s.maneuver && s.maneuver.type;
      if (li < nLegs - 1 && type === 'arrive') return;
      const text = li > 0 && type === 'depart' ? `Continue${s.name ? ' on ' + s.name : ''}` : stepText(s);
      steps.push({ text, name: s.name || '', distance: s.distance, duration: s.duration });
    });
  });
  return {
    coords: r.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
    distance: r.distance,
    duration: r.duration,
    steps,
    via: viaName(steps),
    source: 'osrm',
  };
}

const lngLat = (p) => `${p[1].toFixed(6)},${p[0].toFixed(6)}`;

async function fetchOsrmRoutes(from, to) {
  const url =
    `${OSRM_URL}/route/v1/driving/${lngLat(from)};${lngLat(to)}` +
    `?alternatives=3&overview=full&geometries=geojson&steps=true`;
  const data = await fetchJson(url);
  if (data.code !== 'Ok' || !data.routes || !data.routes.length) throw new Error(`OSRM said ${data.code}`);
  return data.routes.map(parseRoute);
}

async function fetchOsrmVia(from, via, to) {
  const url =
    `${OSRM_URL}/route/v1/driving/${lngLat(from)};${lngLat(via)};${lngLat(to)}` +
    `?alternatives=false&overview=full&geometries=geojson&steps=true`;
  const data = await fetchJson(url);
  if (data.code !== 'Ok' || !data.routes || !data.routes.length) throw new Error(`OSRM said ${data.code}`);
  return parseRoute(data.routes[0]);
}

// Extra routes through side points when OSRM found fewer than 3 routes.
// A detour is kept only if it is a genuinely different road and not absurdly long.
async function detourRoutes(from, to, base) {
  const need = 3 - base.length;
  if (need <= 0 || geo.haversine(from, to) < 500) return [];
  const spots = [
    { t: 0.5, side: 1, amount: 0.25 },
    { t: 0.5, side: -1, amount: 0.25 },
    { t: 0.4, side: 1, amount: 0.45 },
    { t: 0.6, side: -1, amount: 0.45 },
  ];
  const results = await Promise.allSettled(
    spots.slice(0, need * 2).map((s) => fetchOsrmVia(from, geo.detourPoint(from, to, s.t, s.side, s.amount), to))
  );
  const fastest = Math.min(...base.map((r) => r.duration));
  const candidates = results
    .filter((r) => r.status === 'fulfilled')
    .map((r) => r.value)
    .filter((r) => r.duration <= fastest * 1.8 + 120)
    .sort((a, b) => a.duration - b.duration);

  const out = [];
  for (const c of candidates) {
    const similar = [...base, ...out].some((r) => geo.overlap(c.coords, r.coords, 0, 80) >= 0.8);
    if (similar) continue;
    out.push(c);
    if (out.length >= need) break;
  }
  return out;
}

// ---------- Offline fallback ----------
function syntheticRoutes(from, to) {
  const variants = [
    { bump: 0.06, roadFactor: 1.25, speed: 7.5, via: 'Via Route A' },
    { bump: -0.14, roadFactor: 1.18, speed: 6.2, via: 'Via Route B' },
    { bump: 0.24, roadFactor: 1.45, speed: 8.6, via: 'Via Route C' },
  ];
  const N = 60;
  const dLat = to[0] - from[0];
  const dLng = to[1] - from[1];
  return variants.map((v, variant) => {
    const coords = [];
    for (let i = 0; i <= N; i++) {
      const t = i / N;
      const off = v.bump * Math.sin(Math.PI * t);
      coords.push([from[0] + dLat * t - dLng * off, from[1] + dLng * t + dLat * off]);
    }
    const len = geo.cumulative(coords).pop();
    const distance = len * v.roadFactor;
    return {
      coords,
      distance,
      duration: distance / v.speed,
      steps: [
        { text: 'Head toward the destination', name: '', distance: distance * 0.45, duration: 0 },
        { text: 'Continue on this route', name: '', distance: distance * 0.55, duration: 0 },
        { text: 'Arrive at destination', name: '', distance: 0, duration: 0 },
      ],
      via: v.via,
      source: 'simulated',
      variant,
    };
  });
}

// ---------- Public API ----------
// Always resolves with at least one route.
async function getRoutes(from, to, { detours = true } = {}) {
  const key = [...from, ...to].map((n) => n.toFixed(4)).join(',') + (detours ? 'd' : '');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < CACHE_MS) return hit.routes;

  let routes;
  if (isDown()) {
    routes = syntheticRoutes(from, to);
  } else {
    try {
      routes = await fetchOsrmRoutes(from, to);
    } catch (err) {
      markDown(err);
      routes = syntheticRoutes(from, to);
    }
    if (detours && routes[0].source === 'osrm' && routes.length < 3) {
      try {
        routes = routes.concat(await detourRoutes(from, to, routes));
      } catch {
        /* the normal routes are enough */
      }
    }
  }
  cache.set(key, { t: Date.now(), routes });
  if (cache.size > 300) cache.delete(cache.keys().next().value);
  return routes;
}

// Travel time + distance from `from` to every point in `points` (one request
// per 90 points). Falls back to a rough estimate (approx: true) when OSRM fails.
async function getTable(from, points) {
  const estimate = (p) => {
    const d = geo.haversine(from, p) * 1.35;
    return { duration: d / 7, distance: d, approx: true };
  };
  if (!points.length) return [];
  if (isDown()) return points.map(estimate);

  const out = [];
  try {
    for (let i = 0; i < points.length; i += 90) {
      const chunk = points.slice(i, i + 90);
      const coords = [from, ...chunk].map(lngLat).join(';');
      const data = await fetchJson(
        `${OSRM_URL}/table/v1/driving/${coords}?sources=0&annotations=duration,distance`,
        8000
      );
      if (data.code !== 'Ok') throw new Error(`OSRM said ${data.code}`);
      const dur = data.durations && data.durations[0];
      const dist = data.distances && data.distances[0];
      chunk.forEach((p, j) => {
        const d = dur ? dur[j + 1] : null;
        if (d == null) out.push(estimate(p));
        else out.push({ duration: d, distance: dist && dist[j + 1] != null ? dist[j + 1] : geo.haversine(from, p) * 1.3, approx: false });
      });
    }
    return out;
  } catch (err) {
    markDown(err);
    return points.map(estimate);
  }
}

// Adds everything the simulation needs to a raw route
function prepare(raw) {
  const cum = geo.cumulative(raw.coords);
  const total = cum[cum.length - 1] || 1;
  const stepStarts = [];
  let acc = 0;
  for (const s of raw.steps || []) {
    stepStarts.push(acc);
    acc += s.distance;
  }
  const route = { ...raw, cum, total, scale: raw.distance / total, stepStarts };
  route.eta = traffic.routeEta(route, 0);
  route.trafficDelay = Math.max(0, route.eta - route.duration);
  return route;
}

// Best-effort street name for a point (OpenStreetMap Nominatim). Returns null on failure.
async function reverseGeocode(lat, lng) {
  if (isDown()) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=17`,
      { signal: ctrl.signal, headers: { 'User-Agent': 'ambulance-route-optimizer-student-project' } }
    );
    if (!res.ok) return null;
    const data = await res.json();
    return data.display_name ? data.display_name.split(',').slice(0, 3).join(',').trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { getRoutes, getTable, prepare, reverseGeocode };