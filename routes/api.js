// REST API. The live updates go over WebSocket (see server.js).
const express = require('express');
const sim = require('../services/simulation');

const router = express.Router();

// Wraps async handlers so errors go to the error handler below
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

router.get('/health', (req, res) => res.json({ ok: true }));
router.get('/state', (req, res) => res.json(sim.fullSnapshot(true)));
router.get('/hospitals', (req, res) => res.json(sim.getHospitals()));
router.get('/trips', (req, res) => res.json(sim.getTrips()));

// ----- the trip -----
router.post('/trip/plan', wrap(async (req, res) => res.status(201).json({ trip: await sim.planTrip(req.body || {}) })));
router.post('/trip/start', wrap(async (req, res) => res.json({ trip: await sim.startTrip() })));
router.post(
  '/trip/hospital',
  wrap(async (req, res) => res.json({ trip: await sim.selectHospital((req.body || {}).hospitalId) }))
);
router.post('/trip/pickup', wrap(async (req, res) => res.json({ trip: await sim.markPickedUp() })));
router.post('/trip/arrive', wrap(async (req, res) => res.json({ trip: sim.markArrived() })));
router.post('/trip/cancel', wrap(async (req, res) => {
  sim.cancelTrip();
  res.json({ ok: true });
}));

// ----- location -----
router.post('/mode', wrap(async (req, res) => {
  await sim.setMode((req.body || {}).mode);
  res.json({ ok: true });
}));
router.post('/ambulance/position', wrap(async (req, res) => {
  const { lat, lng } = req.body || {};
  await sim.setAmbulancePosition(lat, lng);
  res.json({ ok: true });
}));
router.post('/gps', wrap(async (req, res) => res.json(sim.updateGps(req.body || {}))));

// ----- demo controls -----
router.post('/traffic/jam', wrap(async (req, res) => res.status(201).json({ zone: await sim.addJam() })));
router.post('/traffic/clear', (req, res) => {
  sim.clearJams();
  res.json({ ok: true });
});
router.post('/traffic/auto', (req, res) => {
  sim.setAutoTraffic((req.body || {}).on);
  res.json({ ok: true });
});
router.post('/sim/speed', (req, res) => {
  sim.setSpeed((req.body || {}).speed);
  res.json({ ok: true });
});
router.post('/sim/reset', (req, res) => {
  sim.reset();
  res.json({ ok: true });
});

// Error handler: sends the message back as JSON
router.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: err.message || 'Something went wrong' });
});

module.exports = router;