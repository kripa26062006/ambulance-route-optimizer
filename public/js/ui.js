// Draws the panels, cards, tables and toasts (no map code here).
const UI = (() => {
  const $ = (id) => document.getElementById(id);

  const TYPE = {
    cardiac: ['🫀', 'Cardiac Emergency'],
    accident: ['🚗', 'Accident / Trauma'],
    stroke: ['🧠', 'Stroke / Neuro'],
    pregnancy: ['🤰', 'Pregnancy / Maternity'],
    child: ['🧒', 'Child Emergency'],
    burns: ['🔥', 'Burns'],
    breathing: ['🫁', 'Breathing Difficulty'],
    other: ['🩺', 'Medical Emergency'],
  };
  const PRIO = { critical: 'High Priority', serious: 'Medium Priority', minor: 'Low Priority' };
  const PHASES = [
    ['dispatched', 'Dispatched'],
    ['to_patient', 'To patient'],
    ['picked_up', 'Picked up'],
    ['to_hospital', 'To hospital'],
    ['arrived', 'Arrived'],
  ];
  const PHASE_LABEL = {
    dispatched: 'Dispatched',
    to_patient: 'En route to patient',
    picked_up: 'Patient picked up',
    to_hospital: 'En route to hospital',
    arrived: 'Completed',
    cancelled: 'Cancelled',
  };
  const LOG_ICON = { info: 'ℹ️', success: '✅', warn: '🚧', reroute: '🔀' };

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtMin = (s) => (s == null ? '—' : s < 45 ? '<1 min' : `${Math.round(s / 60)} min`);
  const fmtKm = (m) => (m == null ? '—' : `${(m / 1000).toFixed(1)} km`);
  const fmtDist = (m) => (m == null ? '—' : m < 1000 ? `${Math.max(10, Math.round(m / 10) * 10)} m` : `${(m / 1000).toFixed(1)} km`);
  const fmtTime = (t) => new Date(t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
  const fmtClock = (t) => new Date(t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const setText = (id, text) => {
    const el = $(id);
    if (el) el.textContent = text;
  };

  // ---------- right panel ----------
  function renderEmergency(em, hospitalName) {
    const card = $('card-emergency');
    if (!em) return (card.hidden = true);
    card.hidden = false;
    const [icon, label] = TYPE[em.type] || TYPE.other;
    const live = em.phase !== 'arrived' && em.phase !== 'cancelled';
    card.innerHTML = `
      <div class="card-head">${live ? '<span class="pulse"></span>' : ''}<b>${live ? 'Active Emergency' : 'Emergency'}</b><span class="tag id">#${esc(em.id)}</span></div>
      <div class="em-box ${esc(em.priority)}">
        <div class="em-ico">${icon}</div>
        <div><b>${esc(label)}</b><span class="tag ${esc(em.priority)}">${PRIO[em.priority]}</span></div>
      </div>
      <div class="row"><span>📍</span><span>${esc(em.address)}</span></div>
      <div class="row"><span>🕒</span><span>Reported: ${fmtTime(em.reportedAt)}</span></div>
      ${em.phase === 'arrived' ? `<div class="done">✅ Patient delivered to ${esc(hospitalName || em.hospitalName)}</div>` : ''}
      ${em.phase === 'cancelled' ? '<div class="cancelled">This emergency was cancelled.</div>' : ''}`;
  }

  function renderAmbulance(em, live) {
    const card = $('card-ambulance');
    if (!em || !live || !live.ambulance || em.phase === 'arrived' || em.phase === 'cancelled') return (card.hidden = true);
    card.hidden = false;
    const idx = PHASES.findIndex((p) => p[0] === em.phase);
    card.innerHTML = `
      <div class="amb-row">
        <div class="amb-big">🚑</div>
        <div><b>${esc(live.ambulance.name)}</b><div class="st"><span class="dot"></span>${esc(live.ambulance.status)}</div></div>
      </div>
      <div class="phases">${PHASES.map((p, i) => `<span class="${i < idx ? 'done' : i === idx ? 'now' : ''}">${p[1]}</span>`).join('')}</div>
      <div class="nav-next" id="nav-next">➡️ Calculating route…</div>
      <div class="stats">
        <div><span id="amb-eta">—</span><small>ETA</small></div>
        <div><span id="amb-dist">—</span><small>Remaining</small></div>
      </div>`;
    updateLive(live);
  }

  function renderRoutes(leg) {
    const card = $('card-routes');
    const bar = $('bottombar');
    if (!leg) {
      card.hidden = true;
      bar.hidden = true;
      return;
    }
    card.hidden = false;
    bar.hidden = false;
    const simulated = leg.routes.some((r) => r.source === 'simulated');
    card.innerHTML = `
      <div class="card-head"><b>Route Options</b><small>to ${leg.kind === 'pickup' ? 'patient' : 'hospital'}</small></div>
      ${leg.routes
        .map((r) => {
          const act = r.id === leg.activeId;
          return `<div class="route ${act ? 'active' : ''}">
            <div class="r-top"><b>${esc(r.label)}</b><span class="r-eta">${fmtMin(r.eta)}</span>${act ? '<span class="check">✓</span>' : ''}</div>
            <div class="r-sub">${fmtKm(r.distance)} • ${esc(r.via)}${r.trafficDelay > 20 ? ` • <span class="delay">+${fmtMin(r.trafficDelay)} traffic</span>` : ''}</div>
          </div>`;
        })
        .join('')}
      ${simulated ? '<div class="note">⚠ Road routing service not reachable, showing simulated routes.</div>' : ''}`;

    bar.innerHTML =
      leg.routes
        .map(
          (r) => `<div class="tile ${r.id === leg.activeId ? 'active' : ''}">
            <div class="t-min">🚗 ${fmtMin(r.eta)}</div><small>${fmtKm(r.distance)}</small></div>`
        )
        .join('') +
      `<div class="legend"><b>Live Traffic</b>
        <span><i style="background:#22c55e"></i>Fast</span>
        <span><i style="background:#f59e0b"></i>Moderate</span>
        <span><i style="background:#ef4444"></i>Heavy</span></div>`;
  }

  function renderHospitals(ranked, em) {
    const card = $('card-hospitals');
    if (!em || !ranked || !ranked.length) return (card.hidden = true);
    card.hidden = false;
    card.innerHTML = `
      <div class="card-head"><b>Nearest Hospitals</b><small>best match first</small></div>
      ${ranked
        .slice(0, 4)
        .map(
          (h, i) => `<div class="hosp ${i === 0 ? 'chosen' : ''}" data-id="${esc(h.id)}">
            <div class="h-badge">H</div>
            <div><b>${esc(h.name)}</b><small>${fmtKm(h.distance)} • ${fmtMin(h.etaSec)}</small>
              ${i === 0 ? `<div class="why">Why: ${esc(h.why)}</div>` : ''}</div>
            <div class="tags">${i === 0 ? '<span class="chip best">Selected</span>' : ''}${h.tags
              .map((t) => `<span class="chip ${t.startsWith('Beds') ? 'low' : ''}">${esc(t)}</span>`)
              .join('')}</div>
          </div>`
        )
        .join('')}`;
  }

  function renderLog(events) {
    const card = $('card-log');
    if (!events || !events.length) return (card.hidden = true);
    card.hidden = false;
    card.innerHTML =
      `<div class="card-head"><b>Live Log</b></div>` +
      events
        .slice(0, 8)
        .map((e) => `<div class="log-item"><time>${fmtClock(e.at)}</time><span>${LOG_ICON[e.level] || ''} ${esc(e.text)}</span></div>`)
        .join('');
  }

  // Called on every tick: only updates the numbers that change
  function updateLive(live) {
    if (!live || !live.ambulance) return;
    setText('amb-eta', fmtMin(live.eta));
    setText('amb-dist', fmtDist(live.remainingDistance));
    const nav = $('nav-next');
    if (nav && live.next) nav.innerHTML = `➡️ ${esc(live.next.text)} <b>in ${fmtDist(live.next.distance)}</b>`;
    if (live.eta != null) {
      const r = document.querySelector('.route.active .r-eta');
      if (r) r.textContent = fmtMin(live.eta);
      const t = document.querySelector('.tile.active .t-min');
      if (t) t.textContent = `🚗 ${fmtMin(live.eta)}`;
    }
  }

  function renderForm(visible) {
    $('card-new').hidden = !visible;
  }

  // ---------- other pages ----------
  function viewHtml(name, s) {
    if (!s) return '<div class="empty">Loading…</div>';
    if (name === 'requests') {
      if (!s.requests.length) return '<div class="empty">No emergencies yet. Create one from the Live Map page.</div>';
      return `<table><tr><th>ID</th><th>Type</th><th>Priority</th><th>Ambulance</th><th>Hospital</th><th>Status</th><th>Time</th></tr>
        ${s.requests
          .map(
            (r) => `<tr><td><b>${esc(r.id)}</b></td><td>${(TYPE[r.type] || TYPE.other).join(' ')}</td>
            <td><span class="tag ${esc(r.priority)}">${PRIO[r.priority]}</span></td><td>${esc(r.ambulanceName)}</td>
            <td>${esc(r.hospitalName)}</td><td>${PHASE_LABEL[r.phase] || esc(r.phase)}</td><td>${fmtTime(r.reportedAt)}</td></tr>`
          )
          .join('')}</table>`;
    }
    if (name === 'fleet') {
      return `<table><tr><th>Ambulance</th><th>Type</th><th>Status</th><th>Position</th></tr>
        ${s.ambulances
          .map(
            (a) => `<tr><td><b>${esc(a.name)}</b></td><td>${esc(a.type)}</td>
            <td><span class="dot ${a.status === 'Available' ? '' : 'off'}"></span> ${esc(a.status)}</td>
            <td>${a.pos[0].toFixed(4)}, ${a.pos[1].toFixed(4)}</td></tr>`
          )
          .join('')}</table>`;
    }
    if (name === 'hospitals') {
      return `<table><tr><th>Hospital</th><th>Specialties</th><th>ICU</th><th>Beds</th><th>Est. price</th></tr>
        ${s.hospitals
          .map(
            (h) => `<tr><td><b>${esc(h.name)}</b><br><small>${esc(h.area)}</small></td>
            <td>${h.specialties.map((x) => `<span class="sp">${esc(x)}</span>`).join('')}</td>
            <td>${h.icu ? '✅' : '—'}</td><td>${h.beds <= 3 ? `<span class="delay">${h.beds} (low)</span>` : h.beds}</td>
            <td>₹${h.price.toLocaleString('en-IN')}</td></tr>`
          )
          .join('')}</table>
        <p class="empty">Hospital locations are approximate and beds/prices are sample data for this demo.</p>`;
    }
    if (name === 'analytics') {
      const done = s.requests.filter((r) => r.phase === 'arrived').length;
      const live = s.requests.filter((r) => !['arrived', 'cancelled'].includes(r.phase)).length;
      const free = s.ambulances.filter((a) => a.status === 'Available').length;
      return `<div class="kpis">
          <div class="kpi"><b>${s.requests.length}</b><small>Total requests</small></div>
          <div class="kpi"><b>${done}</b><small>Completed</small></div>
          <div class="kpi"><b>${live}</b><small>In progress</small></div>
          <div class="kpi"><b>${free}/${s.ambulances.length}</b><small>Ambulances available</small></div>
        </div><p class="empty">Charts (response times, requests per day) come in the next step.</p>`;
    }
    if (name === 'settings') {
      const src = s.leg ? (s.leg.routes[0].source === 'osrm' ? 'OSRM (real roads)' : 'Simulated (offline)') : 'OSRM (real roads), simulated when offline';
      return `<table>
          <tr><td>Simulation speed</td><td><b>${s.speed}x</b> (change it with the Speed box above the map)</td></tr>
          <tr><td>Routing source</td><td>${src}</td></tr>
          <tr><td>Traffic data</td><td>Simulated (live traffic API can be plugged in later)</td></tr>
          <tr><td>Demo area</td><td>Bengaluru</td></tr>
        </table>`;
    }
    return '';
  }

  // ---------- toasts ----------
  function toast(e) {
    const el = document.createElement('div');
    el.className = 'toast ' + (e.level || 'info');
    el.textContent = e.text;
    $('toasts').appendChild(el);
    setTimeout(() => el.remove(), 5000);
  }

  return { esc, renderEmergency, renderAmbulance, renderRoutes, renderHospitals, renderLog, renderForm, updateLive, viewHtml, toast, fmtMin, setText };
})();
