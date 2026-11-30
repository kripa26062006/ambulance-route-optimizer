// Draws the panels, cards and pages from the state the server sends.
// (Nothing here talks to the server - app.js does that.)
const UI = (() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const show = (id, on) => ($(id).hidden = !on);

  const mins = (sec) => {
    const m = Math.max(1, Math.round(sec / 60));
    return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
  };
  const dist = (m) => (m < 1000 ? `${Math.max(0, Math.round(m / 10) * 10)} m` : `${(m / 1000).toFixed(1)} km`);
  const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const rupee = (p) => '₹' + Number(p).toLocaleString('en-IN');
  const na = '<span class="na">not available</span>';

  const TYPE_LABEL = {
    cardiac: 'Heart attack / chest pain',
    accident: 'Accident / injury',
    stroke: 'Stroke',
    breathing: 'Breathing problem',
    pregnancy: 'Pregnancy / delivery',
    child: 'Child emergency',
    burns: 'Burns',
    other: 'Other',
  };
  const TYPE_ICON = { cardiac: '❤️', accident: '🚗', stroke: '🧠', breathing: '🫁', pregnancy: '🤰', child: '🧒', burns: '🔥', other: '🚨' };
  const MOVING = ['to_patient', 'at_patient', 'to_hospital'];

  function toast(text, level = 'info') {
    const t = document.createElement('div');
    t.className = 'toast ' + level;
    t.textContent = text;
    $('toasts').appendChild(t);
    setTimeout(() => t.remove(), level === 'error' ? 6000 : 4500);
  }

  // ----- top bar + demo toolbar -----
  function renderTop(S) {
    document.querySelectorAll('#modeSeg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === S.mode));
    $('connDot').classList.toggle('off', !S.connected);
    $('connText').textContent = S.connected ? 'Connected' : 'Reconnecting…';
    show('demoBar', S.mode === 'demo');
    $('speedSel').value = String(S.speed);
    $('autoTraffic').checked = !!S.autoTraffic;
    const moving = !!(S.trip && MOVING.includes(S.trip.phase));
    $('btnJam').disabled = !(S.leg && moving);
    $('btnMoveAmb').disabled = moving;
  }

  function gpsChip(S) {
    const a = S.live && S.live.ambulance;
    if (S.mode === 'demo') return '🎬 Simulated position';
    if (!a || !a.hasFix) return '📡 Finding your location…';
    if (a.gpsStale) return '⚠️ GPS signal lost';
    return `📡 GPS ±${a.accuracy != null ? a.accuracy : '?'} m`;
  }

  // ----- the cards on the right -----
  function renderPanel(S, local) {
    const t = S.trip;
    const p = t ? t.phase : null;
    const moving = MOVING.includes(p);

    show('planCard', !t);
    show('startCard', p === 'planning');
    show('navCard', moving);
    show('doneCard', p === 'arrived');
    show('routesCard', moving && !!S.leg);
    show('hospCard', p === 'planning' || moving);

    // planning form
    $('btnOnBoard').classList.toggle('on', local.onBoard);
    if (local.onBoard) {
      $('locText').textContent = '🧑‍⚕️ Patient is already on board. Hospitals are ranked from the ambulance position.';
      $('locText').className = 'loc set';
    } else if (local.patientLoc) {
      $('locText').textContent = `📍 Patient at ${local.patientLoc.lat.toFixed(4)}, ${local.patientLoc.lng.toFixed(4)}`;
      $('locText').className = 'loc set';
    } else {
      $('locText').textContent = 'No location chosen yet';
      $('locText').className = 'loc';
    }
    $('btnFind').disabled = !(local.onBoard || local.patientLoc) || local.busy;
    $('btnFind').textContent = local.busy ? 'Finding hospitals…' : 'Find hospitals';

    if (p === 'planning') {
      $('tripId').textContent = t.id;
      $('startSummary').innerHTML =
        `<div>${TYPE_ICON[t.type]} <b>${esc(TYPE_LABEL[t.type])}</b> <span class="tag ${t.priority}">${esc(t.priority)}</span></div>` +
        `<div class="muted">${t.onBoard ? 'Patient on board' : 'Patient: ' + esc(t.patient.address)}</div>` +
        `<div class="chosen-line">Selected: <b>${esc(t.hospitalName)}</b>${t.hospitalId === t.suggestedId ? ' <span class="chip sug">Suggested</span>' : ' <span class="chip best">Your choice</span>'}</div>` +
        `<div class="muted">Tap any hospital below (or on the map) to choose a different one.</div>`;
    }
    if (p === 'arrived') {
      $('doneSummary').innerHTML =
        `<div><b>${esc(t.hospitalName)}</b></div>` +
        `<div class="kv"><span>Trip time</span><b>${mins(t.durationSec)}</b></div>` +
        `<div class="kv"><span>Distance driven</span><b>${dist(t.distanceM)}</b></div>` +
        `<div class="kv"><span>Automatic reroutes</span><b>${t.reroutes}</b></div>` +
        `<div class="kv"><span>Hospital changes</span><b>${t.hospitalChanges}</b></div>`;
    }
    if (moving) {
      $('btnPickup').hidden = !(p === 'to_patient' || p === 'at_patient');
      $('btnArrive').hidden = p !== 'to_hospital';
      renderSuggest(S);
    }

    renderRoutes(S);
    renderHospitals(S);
    renderLog(S);
  }

  function renderSuggest(S) {
    const t = S.trip;
    const box = $('suggest');
    const better = t.suggestedId && t.suggestedId !== t.hospitalId ? S.hospitals.find((h) => h.id === t.suggestedId) : null;
    if (!better) {
      box.hidden = true;
      return;
    }
    const r = S.ranked.find((x) => x.id === better.id);
    box.hidden = false;
    box.innerHTML =
      `<div>💡 <b>Better option:</b> ${esc(better.name)}${r ? ` <small>(${mins(r.etaSec)} away)</small>` : ''}</div>` +
      `<button class="btn small primary" data-switch="${esc(better.id)}">Switch</button>`;
  }

  function renderRoutes(S) {
    const list = $('routeList');
    if (!S.leg) {
      list.innerHTML = '';
      return;
    }
    list.innerHTML = S.leg.routes
      .map((r) => {
        const active = r.id === S.leg.activeId;
        const delay = r.trafficDelay > 20 ? `<span class="delay">+${mins(r.trafficDelay)} traffic</span>` : '<span class="ok">Clear roads</span>';
        return (
          `<div class="route ${active ? 'active' : ''}">` +
          `<div class="r-top"><b>${esc(r.label)}</b><span class="r-eta">${mins(r.eta)}</span>${active ? '<span class="check">✓</span>' : ''}</div>` +
          `<div class="r-sub">${esc(r.via)} · ${dist(r.distance)} · ${delay}</div></div>`
        );
      })
      .join('');
  }

  function renderHospitals(S) {
    const t = S.trip;
    if (!t || !(t.phase === 'planning' || MOVING.includes(t.phase))) return;
    const byId = new Map(S.hospitals.map((h) => [h.id, h]));
    const rows = S.ranked.map((r) => ({ r, h: byId.get(r.id) })).filter((x) => x.h);
    // the chosen hospital always shows, even if the budget filter left it out of the ranking
    if (t.hospital && !rows.some((x) => x.h.id === t.hospital.id)) {
      rows.unshift({ r: { etaSec: null, why: 'Chosen by you', tags: [] }, h: t.hospital });
    }
    $('hospCount').textContent = `${rows.length} found`;
    const info = S.hospitalsInfo || {};
    $('hospNote').textContent =
      info.warning || 'Hospitals come from OpenStreetMap. Small hospitals often have no beds, ICU or cost listed.';
    $('hospList').innerHTML = rows
      .map(({ r, h }, i) => {
        const chosen = h.id === t.hospitalId;
        const sug = h.id === t.suggestedId;
        const chips =
          (chosen ? '<span class="chip best">Selected</span>' : '') +
          (sug ? '<span class="chip sug">Suggested</span>' : '') +
          (r.tags || []).map((x) => `<span class="chip ${/Low/.test(x) ? 'low' : ''}">${esc(x)}</span>`).join('');
        const eta = r.etaSec != null ? `<span class="h-eta">${r.approx ? '~' : ''}${mins(r.etaSec)}</span>` : '';
        return (
          `<div class="hosp ${chosen ? 'chosen' : ''}" data-id="${esc(h.id)}">` +
          `<div class="h-badge">${i + 1}</div>` +
          `<div class="h-main"><b>${esc(h.name)}</b><small>${esc(h.area || '')}${h.kind === 'clinic' ? ' · clinic' : ''}</small>` +
          `<div class="why">${esc(r.why || '')}</div></div>` +
          `<div class="tags">${eta}${chips}</div></div>`
        );
      })
      .join('');
  }

  function renderLog(S) {
    $('logList').innerHTML =
      (S.events || [])
        .slice(0, 12)
        .map((e) => `<div class="log-item"><time>${clock(e.at)}</time><span>${esc(e.text)}</span></div>`)
        .join('') || '<div class="empty">Nothing yet.</div>';
  }

  // ----- things that change every half second -----
  const PHASE_TEXT = {
    planning: 'Planning trip',
    to_patient: 'Going to the patient',
    at_patient: 'At the patient',
    to_hospital: 'Going to hospital',
    arrived: 'Reached hospital',
  };

  function turnIcon(text) {
    if (/U-turn/i.test(text)) return '↩';
    if (/roundabout/i.test(text)) return '⟳';
    if (/arrive/i.test(text)) return '🏁';
    if (/left/i.test(text)) return '←';
    if (/right/i.test(text)) return '→';
    return '↑';
  }

  function renderLive(S) {
    const L = S.live || {};
    const a = L.ambulance || {};
    const t = S.trip;
    $('ambStatus').textContent = t && PHASE_TEXT[t.phase] ? PHASE_TEXT[t.phase] : 'Available';
    const bits = [];
    if (a.speedKmh != null && a.speedKmh > 1) bits.push(`${Math.round(a.speedKmh)} km/h`);
    bits.push(S.mode === 'demo' ? 'Demo mode' : a.gpsStale ? 'GPS lost' : a.hasFix ? 'Live GPS' : 'Waiting for GPS');
    $('ambSub').textContent = bits.join(' · ');
    $('gpsStatus').textContent = gpsChip(S);

    if (!t || !MOVING.includes(t.phase)) return;
    const toPatient = t.phase === 'to_patient' || t.phase === 'at_patient';
    if (L.next) {
      $('turnIco').textContent = turnIcon(L.next.text);
      $('turnDist').textContent = dist(L.next.distance);
      $('turnText').textContent = L.next.text;
    } else if (t.phase === 'at_patient') {
      $('turnIco').textContent = '🧑‍⚕️';
      $('turnDist').textContent = 'At the patient';
      $('turnText').textContent = S.mode === 'demo' ? 'Loading the patient…' : 'Tap "Patient on board" when ready';
    } else {
      $('turnIco').textContent = '…';
      $('turnDist').textContent = '';
      $('turnText').textContent = 'Calculating route…';
    }
    $('stEtaLbl').textContent = toPatient ? 'To patient' : 'ETA';
    $('stEta').textContent = L.eta != null ? mins(L.eta) : '-';
    $('stDist').textContent = L.remainingDistance != null ? dist(L.remainingDistance) : '-';
    $('stArr').textContent = L.arrivalAt ? clock(L.arrivalAt) : '-';
    $('stHosp').textContent = L.hospitalEta != null ? mins(L.hospitalEta + (toPatient && L.eta ? L.eta : 0)) : '-';
    $('progBar').style.width = Math.round((L.progress || 0) * 100) + '%';
  }

  function renderBottom(S) {
    const bar = $('bottomBar');
    if (!S.leg || !S.trip || !MOVING.includes(S.trip.phase)) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    $('tiles').innerHTML = S.leg.routes
      .map(
        (r) =>
          `<div class="tile ${r.id === S.leg.activeId ? 'active' : ''}"><div class="t-min">${mins(r.eta)}</div>` +
          `<small>${esc(r.label)}</small><small>${esc(r.via)}</small></div>`
      )
      .join('');
  }

  // ----- the other pages -----
  function renderViews(S) {
    const info = S.hospitalsInfo || {};
    $('hospPageNote').textContent =
      (info.warning || `${S.hospitals.length} hospitals and emergency clinics from OpenStreetMap, plus sample details for big hospitals.`) +
      ' Beds, ICU and cost show "not available" when the data is not listed.';
    const yn = (v) => (v === true ? 'Yes' : v === false ? 'No' : na);
    $('hospTable').innerHTML = S.hospitals.length
      ? `<table><thead><tr><th>Name</th><th>Type</th><th>Specialties</th><th>ICU</th><th>Beds</th><th>Est. cost</th><th>Data</th></tr></thead><tbody>` +
        S.hospitals
          .map(
            (h) =>
              `<tr><td><b>${esc(h.name)}</b><br><small class="muted">${esc(h.area || '')}</small></td>` +
              `<td>${h.kind === 'clinic' ? 'Clinic' : 'Hospital'}</td>` +
              `<td>${(h.specialties || []).map((s) => `<span class="sp">${esc(s)}</span>`).join('') || na}</td>` +
              `<td>${yn(h.icu)}</td><td>${h.beds != null ? h.beds : na}</td><td>${h.price != null ? rupee(h.price) : na}</td>` +
              `<td>${/sample/.test(h.source) ? 'Sample + map' : 'OpenStreetMap'}</td></tr>`
          )
          .join('') +
        '</tbody></table>'
      : '<div class="empty">No hospitals loaded yet.</div>';

    const trips = S.trips || [];
    const done = trips.filter((x) => x.phase === 'arrived');
    const avg = done.length ? done.reduce((s, x) => s + x.durationSec, 0) / done.length : 0;
    $('historyBody').innerHTML =
      `<div class="kpis"><div class="kpi"><b>${trips.length}</b><small>Trips</small></div>` +
      `<div class="kpi"><b>${done.length ? mins(avg) : '-'}</b><small>Average trip time</small></div>` +
      `<div class="kpi"><b>${trips.reduce((s, x) => s + x.reroutes, 0)}</b><small>Automatic reroutes</small></div>` +
      `<div class="kpi"><b>${trips.reduce((s, x) => s + x.hospitalChanges, 0)}</b><small>Hospital changes</small></div></div>` +
      (trips.length
        ? `<table><thead><tr><th>Trip</th><th>Emergency</th><th>Hospital</th><th>Time</th><th>Distance</th><th>Reroutes</th><th>Result</th></tr></thead><tbody>` +
          trips
            .map(
              (x) =>
                `<tr><td>${esc(x.id)}<br><small class="muted">${clock(x.startedAt)}</small></td>` +
                `<td>${TYPE_ICON[x.type] || ''} ${esc(TYPE_LABEL[x.type] || x.type)}<br><span class="tag ${x.priority}">${esc(x.priority)}</span></td>` +
                `<td>${esc(x.hospitalName || '-')}</td><td>${mins(x.durationSec)}</td><td>${dist(x.distanceM)}</td>` +
                `<td>${x.reroutes}</td><td>${x.phase === 'arrived' ? '✅ Delivered' : '✕ Ended early'}</td></tr>`
            )
            .join('') +
          '</tbody></table>'
        : '<div class="empty">No trips yet. Finished trips will appear here.</div>');
  }

  function showView(name) {
    document.querySelectorAll('.nav').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
    show('viewHospitals', name === 'hospitals');
    show('viewHistory', name === 'history');
  }

  return { $, esc, toast, mins, renderTop, renderPanel, renderLive, renderBottom, renderViews, showView, TYPE_LABEL };
})();