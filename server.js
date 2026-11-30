const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const sim = require('./services/simulation');
const api = require('./routes/api');

const app = express();
app.use(express.json());
app.use('/api', api);
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Send the full state to every new browser, then push live updates to everyone.
// The driver's phone also sends its GPS position over this same connection.
wss.on('connection', (ws) => {
  ws.send(JSON.stringify(sim.fullSnapshot(true)));
  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg && msg.type === 'gps') sim.updateGps(msg);
    } catch {
      /* ignore bad messages */
    }
  });
});
sim.onUpdate((msg) => {
  const data = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data);
  }
});
sim.start();

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Ambulance Route Optimizer running on http://localhost:${PORT}`);
  if (process.env.OFFLINE_ROUTING === '1') console.log('(offline mode: simulated routes, sample hospitals only)');
});