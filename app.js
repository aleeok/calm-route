/* Calm Route UI: geocoding, routing, signal lookup, map and panel rendering. */
(function () {
  'use strict';
  const E = window.CalmEngine;
  const OSRM = 'https://router.project-osrm.org/route/v1/driving/';
  const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
  const OVERPASS = 'https://overpass-api.de/api/interpreter';

  const $ = (id) => document.getElementById(id);
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  // ---- Map ---------------------------------------------------------------
  const dark = matchMedia('(prefers-color-scheme: dark)').matches && document.documentElement.dataset.theme !== 'light';
  const map = L.map('map', { zoomControl: true }).setView([37.79, -122.35], 11);
  // OpenStreetMap's standard tiles: free, no API key. Dark mode dims them with a CSS filter.
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  if (dark) map.getContainer().classList.add('dark-tiles');
  const routeLayer = L.layerGroup().addTo(map);
  const pinLayer = L.layerGroup().addTo(map);

  // ---- State -------------------------------------------------------------
  const state = { from: null, to: null, routes: [], controls: null, analyses: [], decision: null, selected: 0, picking: 0 };

  function setStatus(msg, err) { const s = $('status'); s.textContent = msg; s.classList.toggle('err', !!err); }

  async function fetchJSON(url, init, timeoutMs = 20000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...init, signal: ctl.signal });
      if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
      return await res.json();
    } finally { clearTimeout(t); }
  }

  async function geocode(text) {
    const m = text.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
    if (m) return { lat: +m[1], lon: +m[2], label: text.trim(), query: text };
    const data = await fetchJSON(`${NOMINATIM}?format=json&limit=1&q=${encodeURIComponent(text)}`, { headers: { Accept: 'application/json' } });
    if (!data.length) throw new Error(`Couldn't find "${text}". Try a fuller address or "lat, lon".`);
    return { lat: +data[0].lat, lon: +data[0].lon, label: data[0].display_name, query: text };
  }

  // Ask OSRM for its alternatives, and separately for a no-motorway route,
  // which is often the one with the fewest highway/street switches.
  async function fetchRoutes(a, b) {
    const coords = `${a.lon},${a.lat};${b.lon},${b.lat}`;
    const q = 'steps=true&overview=full&geometries=geojson';
    const reqs = [
      fetchJSON(`${OSRM}${coords}?alternatives=3&${q}`),
      fetchJSON(`${OSRM}${coords}?exclude=motorway&${q}`).catch(() => null),
    ];
    const [main, noHwy] = await Promise.all(reqs);
    if (!main || main.code !== 'Ok') throw new Error(`No route found (${main && main.message || 'routing error'}).`);
    const all = [...main.routes, ...(noHwy && noHwy.code === 'Ok' ? noHwy.routes : [])];
    return E.dedupe(all);
  }

  // Look up traffic signals, stop signs and yield signs near every maneuver.
  // Best effort: if Overpass is busy, scoring still runs on maneuver types alone.
  async function fetchControls(routes) {
    const seen = new Set(), pts = [];
    for (const r of routes) for (const leg of r.legs) for (const s of leg.steps) {
      const t = s.maneuver.type;
      if (t === 'depart' || t === 'arrive') continue;
      const [lon, lat] = s.maneuver.location;
      const k = `${lat.toFixed(4)},${lon.toFixed(4)}`;
      if (!seen.has(k)) { seen.add(k); pts.push([lat, lon]); }
    }
    if (!pts.length) return [];
    const body = '[out:json][timeout:25];(' +
      pts.slice(0, 250).map(([la, lo]) => `node(around:30,${la},${lo})[highway~"^(traffic_signals|stop|give_way)$"];`).join('') +
      ');out;';
    const data = await fetchJSON(OVERPASS, { method: 'POST', body: 'data=' + encodeURIComponent(body),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, 30000);
    const kindOf = { traffic_signals: 'signal', stop: 'stop', give_way: 'give_way' };
    return data.elements.map((e) => ({ lat: e.lat, lon: e.lon, kind: kindOf[e.tags.highway] }));
  }

  function readOpts() {
    const n = (id, d) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : d; };
    return {
      minSavedMin: n('minSaved', 10), maxTurnsPerMile: n('maxTpm', 1),
      weights: { turn: n('wTurn', 1), transition: n('wSwitch', 2), merge: n('wMerge', 3) },
    };
  }

  function analyze() {
    const o = readOpts();
    const lookup = E.makeControlLookup(state.controls);
    state.analyses = state.routes.map((r) => E.analyzeRoute(r, lookup, o.weights));
    state.decision = E.choose(state.analyses, o);
    state.selected = state.analyses.indexOf(state.decision.pick);
    render();
  }

  // ---- Rendering ---------------------------------------------------------
  const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)} h ${Math.round(m % 60)} min` : `${Math.round(m)} min`);
  const fmtDist = (mi) => (mi < 0.2 ? `${Math.round(mi * 5280 / 10) * 10} ft` : `${mi.toFixed(1)} mi`);

  function render() {
    const d = state.decision, opts = readOpts();
    const v = $('verdict');
    v.hidden = false;
    $('verdictKey').textContent = d.basis === 'speed' ? 'Recommendation · speed wins' : d.basis === 'both' ? 'Recommendation · fastest and simplest' : 'Recommendation · complexity wins';
    const p = d.pick;
    $('verdictText').textContent = `${fmtMin(p.minutes)}, ${p.turns} turn${p.turns === 1 ? '' : 's'}, ${p.transitions} road switch${p.transitions === 1 ? '' : 'es'}, ${p.merges} merge${p.merges === 1 ? '' : 's'}`;
    $('verdictReasons').innerHTML = '';
    const reasons = [...d.reasons];
    if (state.controls === null) reasons.push('Signal data was unavailable, so merges were judged from maneuver types only.');
    for (const r of reasons) { const li = document.createElement('li'); li.textContent = r; $('verdictReasons').appendChild(li); }

    const cards = $('cards');
    cards.innerHTML = '';
    state.analyses.forEach((a, i) => {
      const chips = [];
      if (a === d.pick) chips.push('<span class="chip rec">Recommended</span>');
      if (a === d.fastest) chips.push('<span class="chip">Fastest</span>');
      if (a === d.simplest) chips.push('<span class="chip">Least complex</span>');
      const delta = a.minutes - d.fastest.minutes;
      const el = document.createElement('div');
      el.className = 'card'; el.tabIndex = 0; el.setAttribute('role', 'button');
      el.setAttribute('aria-pressed', String(i === state.selected));
      el.innerHTML = `
        <div class="top"><span class="time">${fmtMin(a.minutes)}</span>
          <span class="dist">${a.miles.toFixed(1)} mi${delta > 0.05 ? ` · +${delta.toFixed(1)} min` : ''}</span>${chips.join('')}</div>
        <div class="metrics">
          <div class="${a.turnsPerMile > opts.maxTurnsPerMile ? 'over' : ''}"><b>${a.turns}</b><span>turns<br>${a.turnsPerMile.toFixed(2)}/mi</span></div>
          <div><b>${a.transitions}</b><span>highway/street switches</span></div>
          <div><b>${a.merges}</b><span>merges without a light</span></div>
          <div><b>${+a.score.toFixed(1)}</b><span>complexity score</span></div>
        </div>`;
      const pick = () => { state.selected = i; render(); };
      el.addEventListener('click', pick);
      el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); pick(); } });
      cards.appendChild(el);
    });

    drawMap();
    drawSteps();
  }

  function drawMap() {
    routeLayer.clearLayers();
    const sel = state.analyses[state.selected];
    state.analyses.forEach((a, i) => {
      if (i === state.selected) return;
      const line = L.polyline(a.route.geometry.coordinates.map(([lo, la]) => [la, lo]),
        { color: css('--alt'), weight: 5, opacity: 0.6, dashArray: '6 8' }).addTo(routeLayer);
      line.on('click', () => { state.selected = i; render(); });
    });
    const latlngs = sel.route.geometry.coordinates.map(([lo, la]) => [la, lo]);
    L.polyline(latlngs, { color: css('--panel') || '#fff', weight: 10, opacity: 0.9 }).addTo(routeLayer);
    L.polyline(latlngs, { color: css('--accent'), weight: 6 }).addTo(routeLayer);
    for (const ev of sel.events) {
      const [lo, la] = ev.step.maneuver.location;
      const isSwitch = ev.tags.includes('to-highway') || ev.tags.includes('to-surface');
      if (!ev.mergeKind && !isSwitch) continue;
      L.circleMarker([la, lo], {
        radius: 7, weight: 2, color: css('--panel') || '#fff', fillOpacity: 1,
        fillColor: ev.mergeKind ? css('--merge') : css('--switch'),
      }).bindTooltip(ev.mergeKind || (ev.tags.includes('to-highway') ? 'Onto highway' : 'Off highway')).addTo(routeLayer);
    }
    map.fitBounds(L.latLngBounds(latlngs), { padding: [30, 30] });
  }

  function drawSteps() {
    const ol = $('steps');
    ol.innerHTML = '';
    const ctlName = { signal: 'Traffic light', stop: 'Stop sign', give_way: 'Yield sign' };
    for (const ev of state.analyses[state.selected].events) {
      const li = document.createElement('li');
      const tags = [];
      if (ev.mergeKind) tags.push(`<span class="t merge">${ev.mergeKind}</span>`);
      if (ev.tags.includes('to-highway')) tags.push('<span class="t switch">Onto highway</span>');
      if (ev.tags.includes('to-surface')) tags.push('<span class="t switch">Off highway</span>');
      if (ev.control && ev.turn) tags.push(`<span class="t ctl">${ctlName[ev.control]}</span>`);
      const text = document.createElement('span');
      text.textContent = E.instruction(ev.step);
      li.appendChild(text);
      li.insertAdjacentHTML('beforeend', `<span class="d">${ev.step.distance ? fmtDist(ev.step.distance / E.M_PER_MI) : ''}</span>${tags.length ? `<span class="tags">${tags.join('')}</span>` : ''}`);
      ol.appendChild(li);
    }
  }

  function drawPins() {
    pinLayer.clearLayers();
    const pin = (p, label) => p && L.circleMarker([p.lat, p.lon], { radius: 8, weight: 3, color: css('--fg'), fillColor: css('--panel'), fillOpacity: 1 })
      .bindTooltip(label).addTo(pinLayer);
    pin(state.from, 'Start'); pin(state.to, 'Destination');
  }

  // ---- Flow --------------------------------------------------------------
  async function run() {
    const btn = $('go');
    btn.disabled = true;
    try {
      setStatus('Finding places…');
      if (!state.from || state.from.query !== $('from').value) state.from = await geocode($('from').value);
      if (!state.to || state.to.query !== $('to').value) state.to = await geocode($('to').value);
      drawPins();
      setStatus('Getting route options…');
      state.routes = await fetchRoutes(state.from, state.to);
      setStatus(`Checking traffic signals along ${state.routes.length} route${state.routes.length === 1 ? '' : 's'}…`);
      try { state.controls = await fetchControls(state.routes); }
      catch (e) { state.controls = null; console.warn('Overpass lookup failed:', e); }
      analyze();
      setStatus(`Compared ${state.routes.length} route${state.routes.length === 1 ? '' : 's'}.`);
    } catch (e) {
      setStatus(e.name === 'AbortError' ? 'A map service took too long to answer. Try again in a moment.' : e.message, true);
    } finally { btn.disabled = false; }
  }

  $('form').addEventListener('submit', (e) => { e.preventDefault(); run(); });
  ['minSaved', 'maxTpm', 'wTurn', 'wSwitch', 'wMerge'].forEach((id) =>
    $(id).addEventListener('input', () => { if (state.routes.length) analyze(); }));

  $('pick').addEventListener('click', () => {
    state.picking = 1;
    setStatus('Click the map to set the start.');
    map.getContainer().style.cursor = 'crosshair';
  });
  map.on('click', (e) => {
    if (!state.picking) return;
    const p = { lat: e.latlng.lat, lon: e.latlng.lng };
    p.label = p.query = `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`;
    if (state.picking === 1) { state.from = p; $('from').value = p.label; state.picking = 2; setStatus('Now click the destination.'); drawPins(); }
    else { state.to = p; $('to').value = p.label; state.picking = 0; map.getContainer().style.cursor = ''; drawPins(); run(); }
  });

  run();
})();
