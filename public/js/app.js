// Main logic: connects the server messages to the map and the panels.
(() => {
  const $ = (id) => document.getElementById(id);
  const TITLES = {
    requests: 'Emergency Requests',
    fleet: 'Fleet Overview',
    hospitals: 'Hospitals',
    analytics: 'Analytics',
    settings: 'Settings',
  };

  let state = null; // last full snapshot from the server
  let currentView = 'map';
  let picked = null; // location chosen for a new emergency
  let lastEventId = 0;
  let firstFull = true;

  // ---------- messages from the server ----------
  function onMessage(msg) {
    if (msg.type === 'full') applyFull(msg);
    else if (msg.type === 'tick') applyTick(msg);
  }

  function applyFull(s) {
    state = s;

    // pop-up messages for important new events (not for old ones on page load)
    const maxId = s.events.reduce((m, e) => Math.max(m, e.id), 0);
    if (firstFull) {
      firstFull = false;
    } else {
      s.events
        .filter((e) => e.id > lastEventId && e.level !== 'info')
        .reverse()
        .forEach((e) => UI.toast(e));
    }
    lastEventId = Math.max(lastEventId, maxId);

    const em = s.emergency;
    const amb = s.live && s.live.ambulance;

    MapView.setZones(s.zones);
    MapView.setHospitals(s.hospitals, s.ranked, em ? em.hospitalId : null);
    MapView.setEmergency(em);
    MapView.setAmbulances(s.ambulances, amb ? amb.id : null);
    if (amb) MapView.moveAmbulance(amb.id, amb.pos, 'ETA ' + UI.fmtMin(s.live.eta));
    MapView.setRoutes(s.leg, amb ? amb.pos : null);

    UI.renderEmergency(em);
    UI.renderAmbulance(em, s.live);
    UI.renderRoutes(s.leg);
    UI.renderHospitals(s.ranked, em);
    UI.renderLog(s.events);

    const formVisible = !em || em.phase === 'arrived' || em.phase === 'cancelled';
    UI.renderForm(formVisible);
    $('speed').value = String(s.speed);
    if (currentView !== 'map') renderView();
  }

  function applyTick(msg) {
    const live = msg.live;
    if (state) state.live = live;
    if (!live || !live.ambulance) return;
    MapView.moveAmbulance(live.ambulance.id, live.ambulance.pos, 'ETA ' + UI.fmtMin(live.eta));
    UI.updateLive(live);
  }

  // ---------- pages ----------
  function renderView() {
    $('view-title').textContent = TITLES[currentView] || '';
    $('view-body').innerHTML = UI.viewHtml(currentView, state);
  }

  function showView(name) {
    currentView = name;
    document.querySelectorAll('.nav').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
    $('view').hidden = name === 'map';
    if (name !== 'map') renderView();
  }

  // ---------- new emergency form ----------
  function setPicked(latlng) {
    picked = latlng ? { lat: latlng.lat, lng: latlng.lng } : null;
    MapView.setPicker(latlng);
    const loc = $('f-loc');
    loc.textContent = picked
      ? `📍 ${picked.lat.toFixed(4)}, ${picked.lng.toFixed(4)}`
      : "📍 Click the map to set the patient's location";
    loc.parentElement.classList.toggle('set', !!picked);
    $('f-submit').disabled = !picked;
  }

  function onMapPick(latlng) {
    if (currentView !== 'map') return;
    if ($('card-new').hidden) return; // an emergency is already running
    setPicked(latlng);
  }

  async function submitForm(e) {
    e.preventDefault();
    if (!picked) return;
    const btn = $('f-submit');
    btn.disabled = true;
    btn.textContent = 'Dispatching…';
    try {
      await API.post('/api/emergencies', {
        lat: picked.lat,
        lng: picked.lng,
        type: $('f-type').value,
        priority: $('f-priority').value,
        specialty: $('f-specialty').value,
        maxPrice: $('f-price').value ? Number($('f-price').value) : null,
      });
      setPicked(null);
    } catch (err) {
      UI.toast({ level: 'error', text: err.message });
      btn.disabled = false;
    }
    btn.textContent = 'Dispatch ambulance';
  }

  // ---------- small things ----------
  function updateClock() {
    $('clock').textContent = new Date().toLocaleString('en-IN', {
      weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true,
    });
  }

  function onStatus(connected) {
    $('live-dot').classList.toggle('off', !connected);
    $('live-text').textContent = connected ? 'Live' : 'Reconnecting…';
  }

  function bindSearch() {
    const input = $('search');
    const box = $('search-results');
    input.addEventListener('input', () => {
      const q = input.value.trim().toLowerCase();
      if (!q || !state) return (box.hidden = true);
      const hits = state.hospitals.filter((h) => (h.name + ' ' + h.area).toLowerCase().includes(q)).slice(0, 6);
      box.innerHTML = hits.length
        ? hits.map((h) => `<button data-id="${h.id}">${UI.esc(h.name)}<small>${UI.esc(h.area)}</small></button>`).join('')
        : '<button disabled>No hospital found</button>';
      box.hidden = false;
    });
    box.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-id]');
      if (!b) return;
      showView('map');
      MapView.showHospital(b.dataset.id);
      box.hidden = true;
      input.value = '';
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.search')) box.hidden = true;
    });
  }

  async function action(fn) {
    try {
      await fn();
    } catch (err) {
      UI.toast({ level: 'error', text: err.message });
    }
  }

  function init() {
    MapView.init(onMapPick);

    document.querySelectorAll('.nav').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
    $('form').addEventListener('submit', submitForm);
    $('f-random').addEventListener('click', () => setPicked(MapView.randomPoint()));
    $('btn-jam').addEventListener('click', () => action(() => API.post('/api/traffic/jam')));
    $('btn-clear').addEventListener('click', () => action(() => API.post('/api/traffic/clear')));
    $('btn-reset').addEventListener('click', () => action(() => API.post('/api/sim/reset')));
    $('speed').addEventListener('change', (e) => action(() => API.post('/api/sim/speed', { speed: Number(e.target.value) })));
    $('card-hospitals').addEventListener('click', (e) => {
      const h = e.target.closest('.hosp');
      if (h) MapView.showHospital(h.dataset.id);
    });

    bindSearch();
    updateClock();
    setInterval(updateClock, 15000);
    API.connect(onMessage, onStatus);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
