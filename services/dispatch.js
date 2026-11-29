// Dispatch logic: which ambulance to send and which hospital to go to.
const geo = require('./geo');
const routing = require('../routes/routing');
const traffic = require('./traffic');

const PRICE_WORD = (p) => `₹${p.toLocaleString('en-IN')}`;

// Nearest free ambulance (straight-line distance)
function pickAmbulance(ambulances, pos) {
  const free = ambulances.filter((a) => a.status === 'Available');
  free.sort((a, b) => geo.haversine(a.pos, pos) - geo.haversine(b.pos, pos));
  return free[0] || null;
}

// Rank hospitals for an emergency. Lower score = better.
//   score = ETA in minutes
//           + 20 if the hospital lacks the needed specialty
//           + 12 if the patient is critical and there is no ICU
//           + 3  if beds are nearly full, +100 if no beds at all
//           + small price weight
async function rankHospitals({ hospitals, from, need, priority, maxPrice }) {
  let budgetRelaxed = false;
  let pool = hospitals.filter((h) => !maxPrice || h.price <= maxPrice);
  if (!pool.length) {
    pool = hospitals;
    budgetRelaxed = true;
  }

  // 1) quick estimate for every hospital (time + specialty/ICU penalties),
  // 2) real routes for the 5 most promising ones
  const estimated = pool
    .map((h) => {
      const est = (geo.haversine(from, [h.lat, h.lng]) * 1.35) / 7;
      let pre = est / 60;
      if (!h.specialties.includes(need) && need !== 'general') pre += 20;
      if (priority === 'critical' && !h.icu) pre += 12;
      return { h, est, pre };
    })
    .sort((a, b) => a.pre - b.pre)
    .slice(0, 5);

  const ranked = await Promise.all(
    estimated.map(async ({ h, est }) => {
      let etaSec = est;
      let distance = geo.haversine(from, [h.lat, h.lng]) * 1.35;
      try {
        const routes = (await routing.getRoutes(from, [h.lat, h.lng])).map(routing.prepare);
        routes.sort((a, b) => a.eta - b.eta);
        etaSec = routes[0].eta;
        distance = routes[0].distance;
      } catch {
        /* keep the estimate */
      }
      const specialtyMatch = h.specialties.includes(need);
      let score = etaSec / 60;
      if (!specialtyMatch && need !== 'general') score += 20;
      if (priority === 'critical' && !h.icu) score += 12;
      if (h.beds === 0) score += 100;
      else if (h.beds <= 3) score += 3;
      score += h.price / 10000;

      const why = [
        `${Math.max(1, Math.round(etaSec / 60))} min away`,
        specialtyMatch ? `${need} care available` : `no ${need} specialist`,
        h.icu ? 'ICU available' : 'no ICU',
        h.beds <= 3 ? 'beds limited' : `${h.beds} beds free`,
        `est. ${PRICE_WORD(h.price)}`,
      ].join(' · ');

      const tags = [];
      if (h.icu) tags.push('ICU Available');
      if (h.beds <= 3) tags.push('Beds: Low');
      return { ...h, etaSec, distance, specialtyMatch, score: Math.round(score * 10) / 10, why, tags };
    })
  );

  ranked.sort((a, b) => a.score - b.score);
  return { ranked, budgetRelaxed };
}

module.exports = { pickAmbulance, rankHospitals };
