// REST API. The live updates go over WebSocket (see server.js).
const express = require('express');
const sim = require('../services/simulation');

const router = express.Router();

// Wraps async handlers so errors go to the error handler below
const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);

router.get('/health', (req, res) => res.json({ ok: true }));
router.get('/state', (req, res) => res.json(sim.fullSnapshot()));
router.get('/hospitals', (req, res) => res.json(sim.hospitals));
router.get('/ambulances', (req, res) => res.json(sim.getAmbulances()));
router.get('/emergencies', (req, res) => res.json(sim.getRequests()));

router.post(
  '/emergencies',
  wrap(async (req, res) => {
    const { lat, lng } = req.body;
    sim.validateLocation(lat, lng);
    const emergency = await sim.createEmergency(req.body);
    res.status(201).json({ emergency });
  })
);

router.post(
  '/traffic/jam',
  wrap(async (req, res) => {
    const zone = await sim.addJam();
    res.status(201).json({ zone });
  })
);

router.post('/traffic/clear', (req, res) => {
  sim.clearJams();
  res.json({ ok: true });
});

router.post('/sim/speed', (req, res) => {
  sim.setSpeed(req.body.speed);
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
