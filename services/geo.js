// Small geometry helpers. All coordinates are [lat, lng].
const R = 6371000; // Earth radius in metres
const rad = (d) => (d * Math.PI) / 180;

// Distance in metres between two [lat, lng] points
function haversine(a, b) {
  const dLat = rad(b[0] - a[0]);
  const dLng = rad(b[1] - a[1]);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// cum[i] = distance in metres from the start of the path to point i
function cumulative(coords) {
  const cum = [0];
  for (let i = 1; i < coords.length; i++) {
    cum.push(cum[i - 1] + haversine(coords[i - 1], coords[i]));
  }
  return cum;
}

// The point that is `d` metres along the path. Returns { pos, idx }
function pointAtDistance(coords, cum, d) {
  const n = coords.length;
  if (n === 1 || d <= 0) return { pos: coords[0], idx: 0 };
  if (d >= cum[n - 1]) return { pos: coords[n - 1], idx: n - 1 };
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= d) lo = mid;
    else hi = mid;
  }
  const seg = cum[hi] - cum[lo] || 1;
  const t = (d - cum[lo]) / seg;
  return {
    pos: [
      coords[lo][0] + (coords[hi][0] - coords[lo][0]) * t,
      coords[lo][1] + (coords[hi][1] - coords[lo][1]) * t,
    ],
    idx: lo,
  };
}

// Fraction (0..1) of sample points of route `a` that lie within `tol` metres of
// route `b` (starting at b's point index `fromIdx`). Used to tell whether two
// routes follow the same roads.
function overlap(a, b, fromIdx = 0, tol = 60) {
  const samples = 15;
  let hit = 0;
  for (let s = 0; s < samples; s++) {
    const p = a[Math.round((s / (samples - 1)) * (a.length - 1))];
    for (let i = fromIdx; i < b.length; i++) {
      if (haversine(p, b[i]) <= tol) {
        hit++;
        break;
      }
    }
  }
  return hit / samples;
}

module.exports = { haversine, cumulative, pointAtDistance, overlap };
