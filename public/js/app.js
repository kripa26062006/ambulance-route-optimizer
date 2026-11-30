// Connects everything: receives live data, handles the driver's buttons.
(() => {
  const $ = UI.$;
  const MOVING = ['to_patient', 'at_patient', 'to_hospital'];

  // what the server told us last
  const S = {
    connected: false,
    mode: 'demo',
    speed: 10,
    autoTraffic: true,
    zones: [],
    trip: null,
    ranked: [],
    leg: null,
    events: [],
    trips: [],
    hospitals: [],
    hospitalsInfo: {},
    live: { ambulance: null },
  };
  // what only this screen knows (before the trip exists on the server)
  const local = { patientLoc: null, onBoard: false, busy: false };
  let lastEventId = null;
  let lastLegId = null;
  let centered = false;
  let gpsSentAt = 0;

  const isMoving = () => !!(S.trip && MOVING.includes(S.trip.phase));

  // ---------- messages from the server ----------
  function onMessage(m) {
    if (m.type === 'full') {
      const hospitals = m.hospitals || S.hospitals;
      const connected = S.connected;
      Object.assign(S, m, { hospitals, connected });
      toastNewEvents(m.events || []);
      renderAll();
    } else if (m.type === 'tick') {
      S.live = m.live;
      S.speed = m.speed;
      renderLive();
    }
  }

  function toastNewEvents(events) {
    if (lastEventId == null) {
      lastEventId = events.length ? events[0].id : 0;
      return;
    }
    events
      .filter((e) => e.id > lastEventId)
      .reverse()
      .forEach((e) => {
        if (e.level !== 'info') UI.toast(e.text, e.level);
      });
    if (events.length) lastEventId = Math.max(lastEventId, events[0].id);
  }

  async function refresh() {
    try {
      onMessage(await API.get('/api/state'));
    } catch (e) {
      /* the next WebSocket message will bring the state */
    }
  }

  // ---------- drawing ----------
  function renderAll() {
    UI.renderTop(S);
    UI.renderPanel(S, local);
    UI.renderLive(S);
    UI.renderBottom(S);
    UI.renderViews(S);
    syncMap();
    syncGps();
  }

  function renderLive() {
    UI.renderLive(S);
    syncAmbulance();
  }

  function syncMap() {
    const t = S.trip;
    const canSelect = !!t && (t.phase === 'planning' || MOVING.includes(t.phase));
    MapView.setHospitals(S.hospitals, { chosenId: t && t.hospitalId, suggestedId: t && t.suggestedId, canSelect });

    if (t && (t.phase === 'planning' || t.phase === 'to_patient' || t.phase === 'at_patient') && !t.onBoard) {
      MapView.setPatient(t.patient);
    } else if (!t && local.patientLoc && !local.onBoard) {
      MapView.setPatient(local.patientLoc);
    } else {
      MapView.setPatient(null);
    }

    MapView.setZones(S.zones);
    MapView.setRoutes(S.leg ? S.leg.routes : [], S.leg && S.leg.activeId);
    if (S.leg && S.leg.id !== lastLegId) {
      lastLegId = S.leg.id;
      MapView.setFollow(true);
      MapView.fitRoute(S.leg.routes, S.leg.activeId);
    }
    if (!S.leg) lastLegId = null;
    $('btnRecenter').hidden = MapView.following || !isMoving();
    syncAmbulance();
  }

  function syncAmbulance() {
    const a = S.live && S.live.ambulance;
    if (!a) return;
    if (S.mode === 'live' && !a.hasFix) {
      MapView.setAmbulance(null);
      return;
    }
    const L = S.live;
    const tip = isMoving() && L.eta != null ? UI.mins(L.eta) : null;
    MapView.setAmbulance(a.pos, tip);
    if (!centered && (S.mode === 'demo' || a.hasFix)) {
      centered = true;
      MapView.center(a.pos, 14);
    }
  }

  // ---------- GPS ----------
  function syncGps() {
    if (S.mode === 'live' && !GPS.active) {
      centered = false;
      GPS.start(
        (fix) => {
          const now = Date.now();
          if (now - gpsSentAt < 1000) return; // at most 1 position per second
          gpsSentAt = now;
          if (!API.send({ type: 'gps', ...fix })) API.post('/api/gps', fix).catch(() => {});
        },
        (err) => UI.toast(GPS.explain(err), 'error')
      );
    } else if (S.mode !== 'live' && GPS.active) {
      GPS.stop();
    }
  }

  // ---------- driver actions ----------
  async function act(fn, okText) {
    try {
      await fn();
      if (okText) UI.toast(okText, 'success');
    } catch (e) {
      UI.toast(e.message, 'error');
    }
    await refresh();
  }

  function pickOnMap(onPick, hint) {
    UI.toast(hint, 'info');
    MapView.pickOnce(onPick);
  }

  // mode switch
  document.querySelectorAll('#modeSeg button').forEach((b) =>
    b.addEventListener('click', () => act(() => API.post('/api/mode', { mode: b.dataset.mode })))
  );

  // step 1: where is the patient
  $('btnMyLoc').addEventListener('click', async () => {
    try {
      const fix = await GPS.getOnce();
      local.patientLoc = { lat: fix.lat, lng: fix.lng };
      local.onBoard = false;
      MapView.center([fix.lat, fix.lng], 15);
      renderAll();
    } catch (err) {
      UI.toast(GPS.explain(err), 'error');
    }
  });
  $('btnPick').addEventListener('click', () =>
    pickOnMap((pos) => {
      local.patientLoc = pos;
      local.onBoard = false;
      renderAll();
    }, 'Tap the patient location on the map')
  );
  $('btnOnBoard').addEventListener('click', () => {
    local.onBoard = !local.onBoard;
    renderAll();
  });

  // step 2: find hospitals
  $('planForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    local.busy = true;
    renderAll();
    try {
      await API.post('/api/trip/plan', {
        lat: local.patientLoc && local.patientLoc.lat,
        lng: local.patientLoc && local.patientLoc.lng,
        onBoard: local.onBoard,
        type: $('fType').value,
        priority: $('fPriority').value,
        maxPrice: Number($('fBudget').value) || null,
      });
    } catch (err) {
      UI.toast(err.message, 'error');
    }
    local.busy = false;
    await refresh();
    renderAll();
  });

  // step 3: go
  $('btnStart').addEventListener('click', () => act(() => API.post('/api/trip/start')));
  $('btnReplan').addEventListener('click', () => act(() => API.post('/api/trip/cancel')));
  $('btnPickup').addEventListener('click', () => act(() => API.post('/api/trip/pickup')));
  $('btnArrive').addEventListener('click', () => act(() => API.post('/api/trip/arrive')));
  $('btnEnd').addEventListener('click', () => act(() => API.post('/api/trip/cancel')));
  $('btnNew').addEventListener('click', () => {
    local.patientLoc = null;
    local.onBoard = false;
    act(() => API.post('/api/trip/cancel'));
  });
  $('btnChange').addEventListener('click', () => {
    const card = $('hospCard');
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    card.classList.add('flash');
    setTimeout(() => card.classList.remove('flash'), 1200);
  });
  $('btnRecenter').addEventListener('click', () => {
    MapView.setFollow(true);
    $('btnRecenter').hidden = true;
    if (S.live.ambulance) MapView.center(S.live.ambulance.pos);
  });

  // choosing a hospital (list, suggestion banner or map popup)
  function chooseHospital(id) {
    if (!S.trip) return UI.toast('Plan a trip first, then choose a hospital.', 'warn');
    if (S.trip.hospitalId === id) return;
    act(() => API.post('/api/trip/hospital', { hospitalId: id }), 'Hospital changed');
  }
  $('hospList').addEventListener('click', (e) => {
    const row = e.target.closest('.hosp');
    if (row) chooseHospital(row.dataset.id);
  });
  $('suggest').addEventListener('click', (e) => {
    const b = e.target.closest('[data-switch]');
    if (b) chooseHospital(b.dataset.switch);
  });

  // demo controls
  $('btnJam').addEventListener('click', () => act(() => API.post('/api/traffic/jam')));
  $('btnClear').addEventListener('click', () => act(() => API.post('/api/traffic/clear')));
  $('speedSel').addEventListener('change', (e) => act(() => API.post('/api/sim/speed', { speed: Number(e.target.value) })));
  $('autoTraffic').addEventListener('change', (e) => act(() => API.post('/api/traffic/auto', { on: e.target.checked })));
  $('btnReset').addEventListener('click', () => {
    local.patientLoc = null;
    local.onBoard = false;
    act(() => API.post('/api/sim/reset'));
  });
  $('btnMoveAmb').addEventListener('click', () =>
    pickOnMap((pos) => act(() => API.post('/api/ambulance/position', pos)), 'Tap where the ambulance should be')
  );

  // menu
  document.querySelectorAll('.nav').forEach((b) => b.addEventListener('click', () => UI.showView(b.dataset.view)));

  // ---------- start ----------
  MapView.init({
    onSelectHospital: chooseHospital,
    onFollowChange: () => ($('btnRecenter').hidden = MapView.following || !isMoving()),
    isDriving: isMoving,
  });
  API.connect(onMessage, (ok) => {
    S.connected = ok;
    UI.renderTop(S);
  });
})();