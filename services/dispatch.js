// Hospital ranking. Ranks EVERY hospital for an emergency; the driver is free to
// pick any of them (the top one is only a suggestion).
//
// Lower score = better:
//   score = ETA in minutes
//         + 20 if the hospital lists specialties but not the one needed (+6 if it lists none)
//         + 12 if the patient is critical and the hospital has no ICU (+4 if unknown)
//         + 5  if the patient is critical and it is a small clinic
//         + 10 if OpenStreetMap says it has no emergency department
//         + 3 if beds are nearly full, +100 if no beds
//         + small price weight (only when the price is known)
const routing = require('../routes/routing');

const rupee = (p) => `₹${p.toLocaleString('en-IN')}`;

function scoreOf(h, etaSec, need, priority) {
  let s = etaSec / 60;
  if (need !== 'general') {
    if (h.specialties && h.specialties.length) {
      if (!h.specialties.includes(need)) s += 20;
    } else {
      s += 6;
    }
  }
  if (priority === 'critical') {
    if (h.icu === false) s += 12;
    else if (h.icu == null) s += 4;
    if (h.kind === 'clinic') s += 5;
  }
  if (h.emergency === false) s += 10;
  if (h.beds === 0) s += 100;
  else if (h.beds != null && h.beds <= 3) s += 3;
  if (h.price != null) s += h.price / 10000;
  return s;
}

function describe(h, x, need) {
  const parts = [`${Math.max(1, Math.round(x.etaSec / 60))} min away`];
  if (need !== 'general') {
    if (h.specialties && h.specialties.length) {
      parts.push(h.specialties.includes(need) ? `${need} care listed` : `no ${need} specialist listed`);
    } else {
      parts.push('specialties not listed');
    }
  }
  if (h.icu === true) parts.push('ICU available');
  else if (h.icu === false) parts.push('no ICU');
  if (h.beds != null) parts.push(h.beds <= 3 ? 'beds limited' : `${h.beds} beds free`);
  if (h.price != null) parts.push(`est. ${rupee(h.price)}`);
  if (h.kind === 'clinic') parts.push('small clinic');
  return parts.join(' · ');
}

function tagsOf(h) {
  const tags = [];
  if (h.icu === true) tags.push('ICU Available');
  if (h.beds != null && h.beds <= 3) tags.push('Beds: Low');
  if (h.emergency === true && h.source === 'osm') tags.push('Emergency');
  if (h.kind === 'clinic') tags.push('Clinic');
  return tags;
}

// Returns { ranked, budgetRelaxed }. `ranked` is sorted best first and has one
// entry per hospital: { id, etaSec, distance, approx, score, why, tags }
async function rankHospitals({ hospitals, from, need, priority, maxPrice }) {
  let budgetRelaxed = false;
  // the budget only excludes hospitals whose price we KNOW is too high
  let pool = hospitals.filter((h) => !maxPrice || h.price == null || h.price <= maxPrice);
  if (!pool.length) {
    pool = hospitals;
    budgetRelaxed = true;
  }
  if (!pool.length) return { ranked: [], budgetRelaxed };

  // 1) one request gives the travel time to every hospital
  const table = await routing.getTable(from, pool.map((h) => [h.lat, h.lng]));
  const items = pool.map((h, i) => ({
    h,
    etaSec: table[i].duration,
    distance: table[i].distance,
    approx: table[i].approx,
  }));
  items.forEach((x) => (x.score = scoreOf(x.h, x.etaSec, need, priority)));
  items.sort((a, b) => a.score - b.score);

  // 2) the 6 most promising get a real route, so their ETA includes traffic
  await Promise.all(
    items.slice(0, 6).map(async (x) => {
      try {
        const routes = (await routing.getRoutes(from, [x.h.lat, x.h.lng], { detours: false }))
          .map(routing.prepare)
          .sort((a, b) => a.eta - b.eta);
        x.etaSec = routes[0].eta;
        x.distance = routes[0].distance;
        x.approx = false;
      } catch {
        /* keep the table estimate */
      }
    })
  );
  items.forEach((x) => (x.score = scoreOf(x.h, x.etaSec, need, priority)));
  items.sort((a, b) => a.score - b.score);

  const ranked = items.map((x) => ({
    id: x.h.id,
    etaSec: Math.round(x.etaSec),
    distance: Math.round(x.distance),
    approx: !!x.approx,
    score: Math.round(x.score * 10) / 10,
    why: describe(x.h, x, need),
    tags: tagsOf(x.h),
  }));
  return { ranked, budgetRelaxed };
}

module.exports = { rankHospitals };