// Everything that happens on the Leaflet map.
const MapView = (() => {
  let map, zoneLayer, routeLayer, hospitalLayer, ambLayer, pinLayer;
  const ambMarkers = {};
  const hospMarkers = {};
  let patientMarker = null;
  let pickerMarker = null;
  let lastFitLeg = null;

  const mkIcon = (cls, html, size) =>
    L.divIcon({ className: cls, html, iconSize: size, iconAnchor: [size[0] / 2, size[1] / 2] });

  const ZONE_COLOR = { heavy: '#ef4444', moderate: '#f59e0b', free: '#22c55e' };
  const ZONE_TEXT = { heavy: 'Heavy traffic', moderate: 'Moderate traffic', free: 'Free flow' };

  function init(onPick) {
    map = L.map('map', { zoomControl: false }).setView([12.9716, 77.5946], 12);
    L.control.zoom({ position: 'bottomleft' }).addTo(map);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);
    zoneLayer = L.layerGroup().addTo(map);
    routeLayer = L.layerGroup().addTo(map);
    hospitalLayer = L.layerGroup().addTo(map);
    pinLayer = L.layerGroup().addTo(map);
    ambLayer = L.layerGroup().addTo(map);
    map.on('click', (e) => onPick && onPick(e.latlng));
    map.on('zoomstart', () => document.body.classList.add('zooming'));
    map.on('zoomend', () => document.body.classList.remove('zooming'));
  }

  function setHospitals(hospitals, ranked, chosenId) {
    hospitalLayer.clearLayers();
    const byId = {};
    (ranked || []).forEach((r) => (byId[r.id] = r));
    hospitals.forEach((h) => {
      const chosen = h.id === chosenId;
      const size = chosen ? [38, 38] : [28, 28];
      const m = L.marker([h.lat, h.lng], {
        icon: mkIcon('hosp-icon' + (chosen ? ' chosen' : ''), '<div class="hosp-body">H</div>', size),
        zIndexOffset: chosen ? 500 : 0,
      }).addTo(hospitalLayer);
      m.bindPopup(
        `<b>${h.name}</b><br>${h.area}<br>` +
          `Specialties: ${h.specialties.join(', ')}<br>` +
          `Est. ₹${h.price.toLocaleString('en-IN')} · ${h.beds} beds · ${h.icu ? 'ICU' : 'no ICU'}`
      );
      if (chosen) {
        const r = byId[h.id];
        const km = r ? ` (${(r.distance / 1000).toFixed(1)} km)` : '';
        m.bindTooltip(`${h.name}${km}`, { permanent: true, direction: 'top', offset: [0, -22], className: 'hosp-tip' });
      }
      hospMarkers[h.id] = m;
    });
  }

  function setAmbulances(list, activeId) {
    list.forEach((a) => {
      const isActive = a.id === activeId;
      let m = ambMarkers[a.id];
      const size = isActive ? [42, 42] : [28, 28];
      if (!m) {
        m = L.marker(a.pos, {
          icon: mkIcon('amb-icon' + (isActive ? ' active' : ''), '<div class="amb-body">🚑</div>', size),
        }).addTo(ambLayer);
        m.bindPopup(`<b>${a.name}</b><br>${a.type} · ${a.status}`);
        m._active = isActive;
        ambMarkers[a.id] = m;
      } else if (m._active !== isActive) {
        m.setIcon(mkIcon('amb-icon' + (isActive ? ' active' : ''), '<div class="amb-body">🚑</div>', size));
        m._active = isActive;
      }
      m.setLatLng(a.pos);
      m.setZIndexOffset(isActive ? 1000 : 0);
      if (isActive && !m._tip) {
        m.bindTooltip('ETA …', { permanent: true, direction: 'right', offset: [22, 0], className: 'eta-tip' });
        m._tip = true;
      } else if (!isActive && m._tip) {
        m.unbindTooltip();
        m._tip = false;
      }
    });
  }

  function moveAmbulance(id, pos, etaText) {
    const m = ambMarkers[id];
    if (!m) return;
    m.setLatLng(pos);
    if (m._tip && etaText) m.setTooltipContent(etaText);
  }

  function setEmergency(em) {
    if (patientMarker) {
      pinLayer.removeLayer(patientMarker);
      patientMarker = null;
    }
    if (em && (em.phase === 'dispatched' || em.phase === 'to_patient')) {
      patientMarker = L.marker([em.lat, em.lng], {
        icon: mkIcon('pin-icon', '<div class="pin-body">📍</div>', [30, 30]),
      }).addTo(pinLayer);
    }
  }

  function setPicker(latlng) {
    if (pickerMarker) {
      pinLayer.removeLayer(pickerMarker);
      pickerMarker = null;
    }
    if (latlng) {
      pickerMarker = L.marker([latlng.lat, latlng.lng], {
        icon: mkIcon('pin-icon picker', '<div class="pin-body">📍</div>', [30, 30]),
      }).addTo(pinLayer);
      map.panTo([latlng.lat, latlng.lng]);
    }
  }

  function setZones(zones) {
    zoneLayer.clearLayers();
    zones.forEach((z) => {
      const color = ZONE_COLOR[z.level] || '#f59e0b';
      L.circle([z.lat, z.lng], { radius: z.radius, color, fillColor: color, fillOpacity: 0.22, weight: 2 })
        .bindTooltip(`${ZONE_TEXT[z.level]} (x${z.multiplier} slower)`)
        .addTo(zoneLayer);
    });
  }

  function setRoutes(leg, ambPos) {
    routeLayer.clearLayers();
    if (!leg) return;
    // other options first (grey), chosen route on top (blue with white outline)
    leg.routes
      .filter((r) => r.id !== leg.activeId)
      .forEach((r) => L.polyline(r.coords, { color: '#94a3b8', weight: 5, opacity: 0.85, dashArray: '2 9', lineCap: 'round' }).addTo(routeLayer));
    const act = leg.routes.find((r) => r.id === leg.activeId);
    if (act) {
      L.polyline(act.coords, { color: '#fff', weight: 11, opacity: 1 }).addTo(routeLayer);
      L.polyline(act.coords, { color: '#2563eb', weight: 7, opacity: 1, lineCap: 'round', lineJoin: 'round' }).addTo(routeLayer);
    }
    if (leg.id !== lastFitLeg && ambPos) {
      lastFitLeg = leg.id;
      map.fitBounds(L.latLngBounds([ambPos, leg.target]), {
        paddingTopLeft: [260, 130],
        paddingBottomRight: [420, 130],
        maxZoom: 15,
      });
    }
  }

  function showHospital(id) {
    const m = hospMarkers[id];
    if (!m) return;
    map.flyTo(m.getLatLng(), 15, { duration: 0.8 });
    m.openPopup();
  }

  function randomPoint() {
    return { lat: 12.9 + Math.random() * 0.12, lng: 77.55 + Math.random() * 0.13 };
  }

  return { init, setHospitals, setAmbulances, moveAmbulance, setEmergency, setPicker, setZones, setRoutes, showHospital, randomPoint };
})();
