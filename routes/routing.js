// Routing: gets real road routes from OSRM (free, no API key).
// If OSRM is unreachable (no internet, server down) it falls back to
// simulated routes so the demo never dies.
const geo = require('../services/geo');
const traffic = require('../services/traffic');

const OSRM_URL = process.env.OSRM_URL || 'https://router.project-osrm.org';
const FORCE_OFFLINE = process.env.OFFLINE_ROUTING === '1';
const CACHE_MS = 4000;
const cache = new Map();
let downUntil = 0; // circuit breaker: skip OSRM for a while after a failure

// ---------- OSRM ----------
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

async function fetchOsrm(from, to) {
  const url =
    `${OSRM_URL}/route/v1/driving/${from[1]},${from[0]};${to[1]},${to[0]}` +
    `?alternatives=3&overview=full&geometries=geojson&steps=true`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`OSRM HTTP ${res.status}`);
    const data = await res.json();
    if (data.code !== 'Ok' || !data.routes || !data.routes.length) {
      throw new Error(`OSRM said ${data.code}`);
    }
    return data.routes.map((r) => {
      const steps = (r.legs[0].steps || []).map((s) => ({
        text: stepText(s),
        name: s.name || '',
        distance: s.distance,
        duration: s.duration,
      }));
      return {
        coords: r.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
        distance: r.distance,
        duration: r.duration,
        steps,
        via: viaName(steps),
        source: 'osrm',
      };
    });
  } finally {
    clearTimeout(timer);
  }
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
async function getRoutes(from, to) {
  const key = [...from, ...to].map((n) => n.toFixed(4)).join(',');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < CACHE_MS) return hit.routes;

  let routes;
  if (FORCE_OFFLINE || Date.now() < downUntil) {
    routes = syntheticRoutes(from, to);
  } else {
    try {
      routes = await fetchOsrm(from, to);
    } catch (err) {
      console.warn(`[routing] OSRM unavailable (${err.message}) - using simulated routes for 30s`);
      downUntil = Date.now() + 30000;
      routes = syntheticRoutes(from, to);
    }
  }
  cache.set(key, { t: Date.now(), routes });
  if (cache.size > 200) cache.delete(cache.keys().next().value);
  return routes;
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
  if (FORCE_OFFLINE || Date.now() < downUntil) return null;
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

module.exports = { getRoutes, prepare, reverseGeocode };
