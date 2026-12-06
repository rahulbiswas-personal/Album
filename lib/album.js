/*
  album.js — shared code used by both the viewer (index.html) and the editor (editor.html).
  It knows the album.json format, the travel modes, and how to draw the route on a Leaflet map.
*/
(function (global) {
  'use strict';

  // Travel modes. "style" is passed to Leaflet when drawing the line for that leg.
  // "arc" means the leg is drawn as a curve (flights) instead of a straight or road line.
  const MODES = {
    drive:  { label: 'Drive',  icon: '🚗', style: { color: '#c2410c', weight: 4, opacity: 0.9 } },
    flight: { label: 'Flight', icon: '✈️', arc: true, style: { color: '#1d4ed8', weight: 2.5, opacity: 0.9, dashArray: '8 8' } },
    ferry:  { label: 'Ferry',  icon: '⛴️', style: { color: '#0891b2', weight: 3, opacity: 0.9, dashArray: '2 7', lineCap: 'round' } },
    train:  { label: 'Train',  icon: '🚆', style: { color: '#7c3aed', weight: 3.5, opacity: 0.9, dashArray: '12 5 2 5' } },
    walk:   { label: 'Walk',   icon: '🥾', style: { color: '#15803d', weight: 3, opacity: 0.9, dashArray: '1 6', lineCap: 'round' } },
    other:  { label: 'Other',  icon: '•',  style: { color: '#6b7280', weight: 2.5, opacity: 0.9, dashArray: '4 4' } }
  };

  const OSM_TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

  // Turn any text into a safe id, e.g. "Tūrangi & Tongariro" -> "turangi-tongariro".
  function slug(text) {
    return String(text || '')
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'item';
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  function parseDate(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
    return m ? { y: +m[1], m: +m[2] - 1, d: +m[3] } : null;
  }
  // "2026-11-15","2026-11-18" -> "15–18 Nov 2026"
  function formatDates(from, to) {
    const a = parseDate(from), b = parseDate(to);
    if (!a && !b) return '';
    if (a && !b) return `${a.d} ${MONTHS[a.m]} ${a.y}`;
    if (!a && b) return `until ${b.d} ${MONTHS[b.m]} ${b.y}`;
    if (a.y === b.y && a.m === b.m && a.d === b.d) return `${a.d} ${MONTHS[a.m]} ${a.y}`;
    if (a.y === b.y && a.m === b.m) return `${a.d}–${b.d} ${MONTHS[a.m]} ${a.y}`;
    if (a.y === b.y) return `${a.d} ${MONTHS[a.m]} – ${b.d} ${MONTHS[b.m]} ${a.y}`;
    return `${a.d} ${MONTHS[a.m]} ${a.y} – ${b.d} ${MONTHS[b.m]} ${b.y}`;
  }

  // Points along a gentle curve between two [lat, lng] points, used for flights.
  function arcPoints(a, b, bend = 0.2, steps = 48) {
    const [lat1, lng1] = a, [lat2, lng2] = b;
    const mLat = (lat1 + lat2) / 2, mLng = (lng1 + lng2) / 2;
    const dLat = lat2 - lat1, dLng = lng2 - lng1;
    // Control point pushed sideways from the midpoint.
    const cLat = mLat + dLng * bend, cLng = mLng - dLat * bend;
    const pts = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps, u = 1 - t;
      pts.push([u * u * lat1 + 2 * u * t * cLat + t * t * lat2,
                u * u * lng1 + 2 * u * t * cLng + t * t * lng2]);
    }
    return pts;
  }

  // The points of the leg that ends at stops[i] (coming from stops[i-1]).
  function legPoints(stops, i) {
    const s = stops[i], p = stops[i - 1];
    if (!s || !p) return null;
    const a = [p.lat, p.lng], b = [s.lat, s.lng];
    const mode = MODES[s.arriveBy] || MODES.other;
    if (mode.arc) return arcPoints(a, b);
    if (Array.isArray(s.route) && s.route.length > 1) return s.route;
    return [a, b];
  }

  // Make sure an album object has every field the pages expect.
  function normalise(album) {
    album = album || {};
    album.version = 1;
    album.title = album.title || 'Untitled collection';
    album.subtitle = album.subtitle || '';
    album.categories = Array.isArray(album.categories) && album.categories.length
      ? album.categories : ['Others'];
    album.cover = album.cover || '';
    album.stops = Array.isArray(album.stops) ? album.stops : [];
    const used = new Set();
    album.stops.forEach(s => {
      s.name = s.name || 'Unnamed stop';
      let id = s.id || slug(s.name), n = 2;
      while (used.has(id)) id = (s.id || slug(s.name)) + '-' + n++;
      s.id = id; used.add(id);
      s.lat = Number(s.lat) || 0; s.lng = Number(s.lng) || 0;
      s.from = s.from || ''; s.to = s.to || '';
      s.arriveBy = s.arriveBy || '';
      s.note = s.note || '';
      s.groups = Array.isArray(s.groups) ? s.groups : [];
      s.groups.forEach(g => {
        g.caption = g.caption || '';
        g.photos = Array.isArray(g.photos) ? g.photos : [];
        g.photos.forEach(ph => { ph.caption = ph.caption || ''; });
      });
    });
    return album;
  }

  // Groups in the album's category order, only those that have photos.
  function groupsWithPhotos(album, stop) {
    const order = album.categories;
    return stop.groups
      .filter(g => g.photos && g.photos.length)
      .sort((a, b) => {
        const ia = order.indexOf(a.category), ib = order.indexOf(b.category);
        return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
      });
  }

  function numberIcon(L, n, active) {
    return L.divIcon({
      className: 'stop-pin' + (active ? ' active' : ''),
      html: `<span>${n}</span>`,
      iconSize: [30, 30], iconAnchor: [15, 15]
    });
  }

  // Draw all legs and numbered markers. Returns handles so pages can update them.
  // options.onStopClick(index) is called when a marker is clicked.
  function drawAlbum(L, map, album, options = {}) {
    const layer = L.layerGroup().addTo(map);
    const lines = [], markers = [];
    album.stops.forEach((s, i) => {
      if (i === 0) return;
      const pts = legPoints(album.stops, i);
      const mode = MODES[s.arriveBy] || MODES.other;
      const line = L.polyline(pts, Object.assign({ interactive: false }, mode.style)).addTo(layer);
      lines.push(line);
    });
    album.stops.forEach((s, i) => {
      const m = L.marker([s.lat, s.lng], {
        icon: numberIcon(L, i + 1, options.activeIndex === i),
        draggable: !!options.draggable,
        title: s.name, riseOnHover: true
      }).addTo(layer);
      m.bindTooltip(escapeHtml(s.name), { direction: 'top', offset: [0, -14] });
      if (options.onStopClick) m.on('click', () => options.onStopClick(i));
      if (options.onStopDrag) m.on('dragend', e => {
        const ll = e.target.getLatLng(); options.onStopDrag(i, ll.lat, ll.lng);
      });
      markers.push(m);
    });
    return {
      layer, lines, markers,
      setActive(idx) {
        markers.forEach((m, i) => m.setIcon(numberIcon(L, i + 1, i === idx)));
      },
      remove() { map.removeLayer(layer); }
    };
  }

  function fitAlbum(L, map, album, padding = 40) {
    const pts = album.stops.map(s => [s.lat, s.lng]);
    if (!pts.length) return map.setView([20, 0], 2);
    if (pts.length === 1) return map.setView(pts[0], 10);
    map.fitBounds(L.latLngBounds(pts), { padding: [padding, padding] });
  }

  // A small legend control listing only the modes this album uses.
  function legendControl(L, album) {
    const used = [...new Set(album.stops.slice(1).map(s => s.arriveBy || 'other'))];
    const ctl = L.control({ position: 'bottomleft' });
    ctl.onAdd = () => {
      const div = L.DomUtil.create('div', 'legend');
      div.innerHTML = used.map(k => {
        const m = MODES[k] || MODES.other, st = m.style;
        return `<div class="legend-row"><svg width="34" height="10"><line x1="2" y1="5" x2="32" y2="5"
          stroke="${st.color}" stroke-width="${st.weight}" stroke-dasharray="${st.dashArray || ''}"
          stroke-linecap="${st.lineCap || 'butt'}"/></svg>${m.label}</div>`;
      }).join('');
      return div;
    };
    return ctl;
  }

  global.Album = {
    MODES, OSM_TILES, OSM_ATTRIBUTION,
    slug, escapeHtml, formatDates, arcPoints, legPoints,
    normalise, groupsWithPhotos, drawAlbum, fitAlbum, legendControl
  };
})(window);
