// Everything drawn on the map (Leaflet + OpenStreetMap tiles).
const MapView = (() => {
  let map;
  let hospLayer, routeLayer, zoneLayer;
  let patientMarker = null;
  let ambMarker = null;
  let follow = true;
  let pickCb = null;
  let canSelect = false;
  let cb = {};
  const hospMarkers = new Map();
  let hospSig = '';

  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function init(callbacks) {
    cb = callbacks;
    map = L.map('map', { zoomControl: false }).setView([12.9716, 77.5946], 13);
    L.control.zoom({ position: 'bottomleft' }).addTo(map);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '© OpenStreetMap contributors',
    }).addTo(map);
    zoneLayer = L.layerGroup().addTo(map);
    routeLayer = L.layerGroup().addTo(map);
    hospLayer = L.layerGroup().addTo(map);

    map.on('click', (e) => {
      if (!pickCb) return;
      const fn = pickCb;
      pickCb = null;
      document.getElementById('map').classList.remove('picking');
      fn({ lat: e.latlng.lat, lng: e.latlng.lng });
    });
    // If the driver drags the map, stop following the ambulance
    map.on('dragstart', () => setFollow(false));
    map.on('zoomstart', () => document.body.classList.add('zooming'));
    map.on('zoomend', () => document.body.classList.remove('zooming'));
    map.on('popupopen', (e) => {
      const btn = e.popup.getElement().querySelector('.go-hosp');
      if (btn) {
        btn.addEventListener('click', () => {
          map.closePopup();
          cb.onSelectHospital(btn.dataset.id);
        });
      }
    });
  }

  function setFollow(on) {
    if (follow === on) return;
    follow = on;
    if (cb.onFollowChange) cb.onFollowChange(on);
  }

  // ---------- hospitals ----------
  function hospIcon(h, state) {
    const big = state === 'chosen' || state === 'suggested';
    const size = big ? 38 : h.kind === 'clinic' ? 20 : 26;
    const mark = state === 'suggested' ? '★' : h.kind === 'clinic' ? '+' : 'H';
    return L.divIcon({
      className: `hosp-icon ${state} ${h.kind === 'clinic' ? 'clinic' : ''}`,
      html: `<div class="hosp-body">${mark}</div>`,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
    });
  }

  function popupHtml(h) {
    const rows = [];
    rows.push(h.kind === 'clinic' ? 'Clinic / nursing home' : 'Hospital');
    if (h.specialties && h.specialties.length) rows.push('Specialties: ' + h.specialties.map(esc).join(', '));
    rows.push(h.icu === true ? 'ICU: available' : h.icu === false ? 'ICU: no' : 'ICU: not listed');
    rows.push(h.beds != null ? `Beds free: ${h.beds}` : 'Beds: not available');
    rows.push(h.price != null ? `Est. cost: ₹${h.price.toLocaleString('en-IN')}` : 'Cost: not available');
    if (h.phone) rows.push('Phone: ' + esc(h.phone));
    const action = canSelect
      ? `<button class="btn primary small go-hosp" data-id="${esc(h.id)}">Go to this hospital</button>`
      : '<small>Plan a trip to choose this hospital.</small>';
    return `<b>${esc(h.name)}</b><br><small>${esc(h.area || '')}</small><div class="pop-rows">${rows.join('<br>')}</div>${action}`;
  }

  // state = { chosenId, suggestedId, canSelect }
  function setHospitals(list, state) {
    canSelect = !!state.canSelect;
    const sig = list.map((h) => h.id).join('|');
    if (sig !== hospSig) {
      hospLayer.clearLayers();
      hospMarkers.clear();
      list.forEach((h) => {
        const m = L.marker([h.lat, h.lng], { icon: hospIcon(h, '') });
        m._h = h;
        m._s = '';
        m.bindPopup(() => popupHtml(h), { minWidth: 210 });
        m.bindTooltip(esc(h.name), { direction: 'top', offset: [0, -10], className: 'hosp-tip' });
        hospMarkers.set(h.id, m);
        hospLayer.addLayer(m);
      });
      hospSig = sig;
    }
    hospMarkers.forEach((m, id) => {
      const s = id === state.chosenId ? 'chosen' : id === state.suggestedId ? 'suggested' : '';
      if (m._s !== s) {
        m._s = s;
        m.setIcon(hospIcon(m._h, s));
        m.setZIndexOffset(s ? 1000 : 0);
      }
    });
  }

  // ---------- patient, ambulance ----------
  function setPatient(pos) {
    if (!pos) {
      if (patientMarker) map.removeLayer(patientMarker);
      patientMarker = null;
      return;
    }
    const ll = [pos.lat != null ? pos.lat : pos[0], pos.lng != null ? pos.lng : pos[1]];
    if (!patientMarker) {
      patientMarker = L.marker(ll, {
        icon: L.divIcon({ className: 'pin-icon', html: '<div class="pin-body">📍</div>', iconSize: [30, 30], iconAnchor: [15, 30] }),
        zIndexOffset: 900,
      }).addTo(map);
      patientMarker.bindTooltip('Patient', { direction: 'top', offset: [0, -28], className: 'hosp-tip' });
    } else {
      patientMarker.setLatLng(ll);
    }
  }

  function setAmbulance(pos, tip) {
    if (!pos) {
      if (ambMarker) map.removeLayer(ambMarker);
      ambMarker = null;
      return;
    }
    if (!ambMarker) {
      ambMarker = L.marker(pos, {
        icon: L.divIcon({ className: 'amb-icon', html: '<div class="amb-body">🚑</div>', iconSize: [44, 44], iconAnchor: [22, 22] }),
        zIndexOffset: 2000,
      }).addTo(map);
      ambMarker.bindTooltip('', { permanent: true, direction: 'top', offset: [0, -22], className: 'eta-tip' });
    }
    ambMarker.setLatLng(pos);
    const t = ambMarker.getTooltip();
    if (tip) {
      t.setContent(tip);
      if (!ambMarker.isTooltipOpen()) ambMarker.openTooltip();
    } else {
      ambMarker.closeTooltip();
    }
    if (follow && cb.isDriving && cb.isDriving()) map.setView(pos, map.getZoom(), { animate: false });
  }

  // ---------- routes + traffic ----------
  const mid = (coords) => coords[Math.floor(coords.length / 2)];

  function setRoutes(routes, activeId) {
    routeLayer.clearLayers();
    if (!routes || !routes.length) return;
    const active = routes.find((r) => r.id === activeId);
    routes
      .filter((r) => r !== active)
      .forEach((r) => {
        L.polyline(r.coords, { color: '#64748b', weight: 6, opacity: 0.55, dashArray: '2 10', lineCap: 'round', interactive: false }).addTo(routeLayer);
        L.marker(mid(r.coords), {
          interactive: false,
          icon: L.divIcon({ className: 'alt-eta', html: `<div>${Math.max(1, Math.round(r.eta / 60))} min</div>`, iconSize: [60, 22], iconAnchor: [30, 11] }),
        }).addTo(routeLayer);
      });
    if (active) {
      L.polyline(active.coords, { color: '#fff', weight: 11, opacity: 0.95, interactive: false }).addTo(routeLayer);
      L.polyline(active.coords, { color: '#2563eb', weight: 6, opacity: 1, interactive: false }).addTo(routeLayer);
    }
  }

  function fitRoute(routes, activeId) {
    const r = (routes || []).find((x) => x.id === activeId);
    if (!r) return;
    map.fitBounds(L.latLngBounds(r.coords), { paddingTopLeft: [240, 120], paddingBottomRight: [400, 130], maxZoom: 16 });
  }

  const ZONE_COLOR = { heavy: '#ef4444', moderate: '#f59e0b', free: '#22c55e' };
  function setZones(zones) {
    zoneLayer.clearLayers();
    (zones || []).forEach((z) => {
      const color = ZONE_COLOR[z.level] || '#f59e0b';
      L.circle([z.lat, z.lng], {
        radius: z.radius,
        color,
        weight: 1,
        fillColor: color,
        fillOpacity: z.kind === 'ambient' ? 0.1 : 0.25,
        interactive: false,
      }).addTo(zoneLayer);
    });
  }

  // ---------- picking a spot ----------
  function pickOnce(fn) {
    pickCb = fn;
    document.getElementById('map').classList.add('picking');
  }
  function cancelPick() {
    pickCb = null;
    document.getElementById('map').classList.remove('picking');
  }

  function center(pos, zoom) {
    map.setView(pos, zoom || map.getZoom(), { animate: true });
  }

  return { init, setHospitals, setPatient, setAmbulance, setRoutes, fitRoute, setZones, pickOnce, cancelPick, center, setFollow, get following() { return follow; } };
})();