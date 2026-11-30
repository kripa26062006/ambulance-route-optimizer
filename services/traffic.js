// Simulated live traffic.
// Traffic is a list of circular "zones". Inside a zone the road is slower by
// `multiplier` (1.7 = 70% slower, 4 = very heavy jam).
// Every route ETA is calculated by walking the route and slowing down the
// parts that pass through a zone, so routes that avoid a jam really are faster.
//
// Zone kinds:
//   ambient  - always there, light background congestion
//   jam      - put there by the "Simulate traffic jam" button
//   dynamic  - appears and disappears on its own (demo mode "auto traffic")
const geo = require('./geo');

let zones = [];
let nextId = 1;

function classify(multiplier) {
  if (multiplier >= 2.2) return 'heavy';
  if (multiplier >= 1.3) return 'moderate';
  return 'free';
}

function addZone({ lat, lng, radius = 300, multiplier = 3.5, kind = 'jam', ttlMs = 0 }) {
  const zone = {
    id: nextId++,
    lat,
    lng,
    radius,
    multiplier,
    kind,
    level: classify(multiplier),
    expiresAt: ttlMs ? Date.now() + ttlMs : null,
  };
  zones.push(zone);
  return zone;
}

// Light background congestion so the map is not empty
function seedAmbient() {
  zones = zones.filter((z) => z.kind !== 'ambient');
  [
    { lat: 12.9756, lng: 77.6066, radius: 600, multiplier: 1.7 }, // MG Road
    { lat: 12.9177, lng: 77.6233, radius: 700, multiplier: 1.8 }, // Silk Board
    { lat: 13.0358, lng: 77.597, radius: 600, multiplier: 1.7 }, // Hebbal
    { lat: 12.9767, lng: 77.5713, radius: 500, multiplier: 1.7 }, // Majestic
  ].forEach((z) => addZone({ ...z, kind: 'ambient' }));
}

// Removes jams and dynamic traffic, keeps the ambient background
function clearJams() {
  zones = zones.filter((z) => z.kind === 'ambient');
}

// Drops zones whose time is up. Returns true if something was removed.
function purgeExpired() {
  const before = zones.length;
  const now = Date.now();
  zones = zones.filter((z) => !z.expiresAt || z.expiresAt > now);
  return zones.length !== before;
}

const getZones = () => zones;
const countDynamic = () => zones.filter((z) => z.kind === 'dynamic').length;

// Slow-down factor at a point (1 = free flow)
function multiplierAt(pos) {
  let m = 1;
  for (const z of zones) {
    if (z.multiplier > m && geo.haversine(pos, [z.lat, z.lng]) <= z.radius) m = z.multiplier;
  }
  return m;
}

// Travel time in seconds for route points fromIdx..end, including traffic
function routeEta(route, fromIdx = 0) {
  const v = route.distance / (route.duration || 1); // average real speed, m/s
  if (!v) return 0;
  let t = 0;
  for (let i = fromIdx; i < route.coords.length - 1; i++) {
    const a = route.coords[i];
    const b = route.coords[i + 1];
    const seg = (route.cum[i + 1] - route.cum[i]) * route.scale; // metres
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    t += (seg / v) * multiplierAt(mid);
  }
  return t;
}

seedAmbient();

module.exports = { addZone, clearJams, purgeExpired, getZones, countDynamic, multiplierAt, routeEta, classify };