// Hospital list. Loads EVERY hospital, nursing home and emergency clinic around
// a point from OpenStreetMap (Overpass API, free, no key), then adds our sample
// details (beds, price, specialties) for the big hospitals we have data for.
//
// OpenStreetMap usually has no beds / price / ICU info for small hospitals, so
// those fields stay `null` (= "not available") and the app shows that honestly.
const fs = require('fs');
const path = require('path');
const geo = require('./geo');

const curated = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/hospitals.json'), 'utf8')).map((h) => ({
  ...h,
  kind: 'hospital',
  source: 'sample',
  emergency: true,
}));

const FORCE_OFFLINE = process.env.OFFLINE_ROUTING === '1';
const ENDPOINTS = process.env.OVERPASS_URL
  ? [process.env.OVERPASS_URL]
  : ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
const CACHE_MS = 15 * 60 * 1000;
const MAX_HOSPITALS = 150;
const cache = new Map();

// A clinic is only listed if it handles emergencies or its name says it is a hospital/nursing home
const CLINIC_OK = /hospital|nursing|emergency|trauma|maternity|polyclinic|medical (centre|center)|multi.?speciality/i;

const SPECIALTY_MAP = {
  cardiology: 'cardiac',
  cardiac_surgery: 'cardiac',
  cardiothoracic_surgery: 'cardiac',
  trauma: 'trauma',
  trauma_surgery: 'trauma',
  orthopaedics: 'trauma',
  orthopedics: 'trauma',
  emergency: 'general',
  neurology: 'neuro',
  neurosurgery: 'neuro',
  obstetrics: 'maternity',
  gynaecology: 'maternity',
  gynecology: 'maternity',
  'gynaecology;obstetrics': 'maternity',
  paediatrics: 'pediatric',
  pediatrics: 'pediatric',
  burns: 'burns',
  general: 'general',
  general_medicine: 'general',
  general_practice: 'general',
  internal_medicine: 'general',
};

function mapSpecialties(tag) {
  if (!tag) return [];
  const out = new Set();
  tag.split(';').forEach((s) => {
    const k = s.trim().toLowerCase().replace(/\s+/g, '_');
    if (k) out.add(SPECIALTY_MAP[k] || k);
  });
  return [...out];
}

// Overpass JSON -> list of our hospital objects
function parseOverpass(json) {
  const out = [];
  for (const el of (json && json.elements) || []) {
    const tags = el.tags || {};
    const lat = el.lat != null ? el.lat : el.center && el.center.lat;
    const lng = el.lon != null ? el.lon : el.center && el.center.lon;
    if (lat == null || lng == null) continue;

    const isHospital = tags.amenity === 'hospital' || tags.healthcare === 'hospital';
    const name = tags.name || tags['name:en'] || '';
    if (!isHospital && !(tags.emergency === 'yes' || CLINIC_OK.test(name))) continue; // ordinary clinic
    if (!isHospital && !name) continue;

    const beds = parseInt(tags.beds, 10);
    const speciality = tags['healthcare:speciality'] || '';
    out.push({
      id: `osm-${el.type}-${el.id}`,
      name: name || 'Hospital (name not listed)',
      area: tags['addr:suburb'] || tags['addr:city'] || tags['addr:street'] || '',
      lat,
      lng,
      kind: isHospital ? 'hospital' : 'clinic',
      source: 'osm',
      specialties: mapSpecialties(speciality),
      price: null,
      icu: /intensive/i.test(speciality) ? true : null,
      beds: Number.isFinite(beds) ? beds : null,
      emergency: tags.emergency === 'yes' ? true : tags.emergency === 'no' ? false : null,
      phone: tags.phone || tags['contact:phone'] || null,
    });
  }
  return out;
}

// OpenStreetMap often lists one hospital twice (a point and a building outline)
function dedupe(list) {
  const kept = [];
  for (const h of list) {
    const dup = kept.find(
      (k) => k.name.toLowerCase() === h.name.toLowerCase() && geo.haversine([k.lat, k.lng], [h.lat, h.lng]) < 250
    );
    if (!dup) kept.push(h);
  }
  return kept;
}

const SKIP_WORDS = ['hospital', 'medical', 'centre', 'center', 'institute', 'clinic', 'research', 'speciality', 'multi'];
const tokens = (n) =>
  n
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 3 && !SKIP_WORDS.includes(w));
const sameNameish = (a, b) => {
  const A = new Set(tokens(a));
  return tokens(b).some((t) => A.has(t));
};

// Adds our sample details (specialties, beds, price, ICU) to matching OSM hospitals,
// and keeps sample hospitals that OSM did not return (if within the radius)
function mergeCurated(osm, center, radiusM) {
  const used = new Set();
  const merged = osm.map((o) => {
    const c = curated.find((c) => {
      const d = geo.haversine([c.lat, c.lng], [o.lat, o.lng]);
      return d < 150 || (d < 700 && sameNameish(c.name, o.name));
    });
    if (!c) return o;
    used.add(c.id);
    return {
      ...o,
      id: c.id,
      name: c.name,
      area: c.area || o.area,
      specialties: c.specialties,
      price: c.price,
      icu: c.icu,
      beds: c.beds,
      emergency: true,
      source: 'sample+osm',
    };
  });
  curated.forEach((c) => {
    if (!used.has(c.id) && geo.haversine(center, [c.lat, c.lng]) <= radiusM) merged.push(c);
  });
  return merged;
}

async function fetchOverpass(lat, lng, radiusM) {
  const around = `(around:${radiusM},${lat},${lng})`;
  const query =
    `[out:json][timeout:25];(` +
    `nwr["amenity"="hospital"]${around};` +
    `nwr["healthcare"="hospital"]${around};` +
    `nwr["amenity"="clinic"]${around};` +
    `nwr["healthcare"="clinic"]["emergency"="yes"]${around};` +
    `);out center tags;`;
  let lastErr;
  for (const url of ENDPOINTS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        body: new URLSearchParams({ data: query }),
        headers: { 'User-Agent': 'ambulance-route-optimizer-student-project' },
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

// Returns { list, source: 'osm' | 'sample', warning }
async function load(lat, lng, radiusKm = 12) {
  const key = `${lat.toFixed(2)},${lng.toFixed(2)},${radiusKm}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < CACHE_MS) return hit.res;

  const center = [lat, lng];
  let osm = null;
  let warning = null;
  if (!FORCE_OFFLINE) {
    try {
      osm = parseOverpass(await fetchOverpass(lat, lng, radiusKm * 1000));
      if (!osm.length) warning = 'OpenStreetMap returned no hospitals here. Showing sample hospitals only.';
    } catch (err) {
      console.warn(`[hospitals] Overpass unavailable (${err.message})`);
      warning = 'Could not reach OpenStreetMap for the full hospital list. Showing sample hospitals only.';
    }
  }

  const list = mergeCurated(dedupe(osm || []), center, radiusKm * 1000)
    .map((h) => ({ ...h, _d: geo.haversine(center, [h.lat, h.lng]) }))
    .sort((a, b) => a._d - b._d)
    .slice(0, MAX_HOSPITALS)
    .map(({ _d, ...h }) => h);

  const res = { list, source: osm && osm.length ? 'osm' : 'sample', warning };
  if (osm && osm.length) cache.set(key, { t: Date.now(), res });
  return res;
}

module.exports = { load, parseOverpass, mergeCurated, dedupe };