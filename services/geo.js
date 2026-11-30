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

// Fraction (0..1) of sample points of path `a` that lie within `tol` metres of
// path `b` (starting at b's point index `fromIdx`). Tells whether two routes
// follow the same roads.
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

// A point beside the straight line a -> b, used to force OSRM to give us a
// different route. t = how far along the line (0..1), side = 1 or -1 (left or
// right), amount = sideways distance as a fraction of the line length.
function detourPoint(a, b, t, side, amount) {
  const lat = a[0] + (b[0] - a[0]) * t;
  const lng = a[1] + (b[1] - a[1]) * t;
  const kx = Math.cos(rad(lat)) || 1;
  const dx = (b[1] - a[1]) * kx;
  const dy = b[0] - a[0];
  const len = Math.hypot(dx, dy) || 1;
  const px = -dy / len;
  const py = dx / len;
  const off = len * amount * side;
  return [lat + py * off, lng + (px * off) / kx];
}

// Where is `pos` on the path? Looks mostly near point index `fromIdx` (fast),
// and searches the whole path if the nearest spot is far (we lost the window).
// Returns { dist (m from the path), travelled (m along the path), idx }.
function snapToPolyline(coords, cum, pos, fromIdx = 0, window = 300) {
  const n = coords.length;
  if (n < 2) return { dist: haversine(coords[0], pos), travelled: 0, idx: 0 };
  const kx = Math.cos(rad(pos[0])) * 111320;
  const ky = 110540;
  let best = { dist: Infinity, travelled: 0, idx: 0 };
  const scan = (from, to) => {
    for (let i = from; i < to; i++) {
      const ax = (coords[i][1] - pos[1]) * kx;
      const ay = (coords[i][0] - pos[0]) * ky;
      const bx = (coords[i + 1][1] - pos[1]) * kx;
      const by = (coords[i + 1][0] - pos[0]) * ky;
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy;
      let t = len2 ? -(ax * dx + ay * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < best.dist) best = { dist: d, travelled: cum[i] + t * (cum[i + 1] - cum[i]), idx: i };
    }
  };
  scan(Math.max(0, fromIdx - 5), Math.min(n - 1, fromIdx + window));
  if (best.dist > 80) scan(0, n - 1);
  return best;
}

module.exports = { haversine, cumulative, pointAtDistance, overlap, detourPoint, snapToPolyline };