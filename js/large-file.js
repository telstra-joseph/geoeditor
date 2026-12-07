(() => {
  'use strict';
  const element = id => document.getElementById(id);
  const dialog = element('largeFileDlg');
  const cache = new Map();
  const pending = new Map();
  const workerUrl = new URL('large-file-worker.js', document.currentScript.src);
  let worker = null;
  let map = null;
  let renderer = null;
  let scaleControl = null;
  let navigation = null;
  let fullscreenButton = null;
  let mapObserver = null;
  let group = null;
  let selected = null;
  let metadata = null;
  let datasetCount = 0;
  let requestId = 0;
  let generation = 0;
  let offset = 0;
  let cacheBytes = 0;
  let revision = 0;
  let refreshing = false;
  let refreshNeeded = false;
  let loadedBounds = null;
  let loadedLevel = null;
  let timer = null;
  let busy = false;
  const budget = () => Number(element('largeBudget').value) * 1024 * 1024;
  const status = text => { element('largeStatus').textContent = text; element('largeStatus').title = text; };
  const mib = bytes => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
  function cacheBudgetForFile(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return 8;
    const size = bytes / (1024 * 1024);
    return size < 10 ? 4 : size < 50 ? 8 : size < 150 ? 16 : 32;
  }
  const filter = () => ({ technology: element('largeTechnology').value ? Number(element('largeTechnology').value) : null, search: element('largeSearch').value.trim(), includeHidden: element('largeShowHidden').checked });
  function startWorker() {
    if (worker) return;
    worker = new Worker(workerUrl);
    worker.onmessage = ({ data }) => {
      const request = pending.get(data.id);
      if (!request) return;
      if (data.progress) {
        element('largeProgress').value = data.progress.fraction;
        status(`${data.progress.stage} · ${Math.round(data.progress.fraction * 100)}%`);
        return;
      }
      pending.delete(data.id);
      if (data.error) request.reject(new Error(data.error)); else request.resolve(data.result);
    };
    worker.onerror = event => {
      pending.forEach(request => request.reject(new Error(event.message || 'Large-file worker failed.')));
      pending.clear();
      status(event.message || 'Large-file worker failed.');
    };
  }
  function call(action, options = {}) {
    startWorker();
    return new Promise((resolve, reject) => {
      const id = ++requestId;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, action, ...options });
    });
  }
  function stopWorker() {
    generation++;
    worker?.terminate(); worker = null;
    pending.forEach(request => request.reject(new Error('Operation cancelled.')));
    pending.clear();
  }
  function setBusy(value) {
    busy = value;
    for (const id of ['largeUpload', 'largeDatasets', 'largeFit', 'largeBudget', 'largeTechnology', 'largeSearch', 'largeShowHidden', 'largeFormat', 'largeExport']) element(id).disabled = value || (!metadata && ['largeFit', 'largeExport', 'largeTechnology', 'largeSearch', 'largeShowHidden'].includes(id));
    element('largeDelete').disabled = value || !datasetCount;
    element('largeCancel').hidden = !value;
    element('largeProgress').hidden = !value;
    if (value) element('largeProgress').value = 0;
  }
  function clearCache() {
    group?.clearLayers();
    cache.clear(); cacheBytes = 0;
    loadedBounds = null; loadedLevel = null;
  }
  function clearSelection() {
    if (selected) { selected.pm?.disable(); map.removeLayer(selected); selected = null; }
    map?.closePopup();
  }
  function styleGeometry(layer, active = false, pointsOnly = false) {
    if (layer.eachLayer) {
      layer.eachLayer(child => { child.feature ||= layer.feature; styleGeometry(child, active, pointsOnly); });
    } else if (layer.setStyle && (!pointsOnly || layer instanceof L.CircleMarker)) {
      const style = KmlRendering.appearance(layer, { zoom: map.getZoom(), selected: active });
      layer.setStyle(style);
      if (layer instanceof L.CircleMarker && layer.getRadius() !== style.radius) layer.setRadius(style.radius);
    }
  }
  function createGeometry(feature, active = false) {
    const geometry = L.geoJSON(feature, { renderer, pmIgnore: !active, pointToLayer: (value, position) => L.circleMarker(position, { renderer }) });
    styleGeometry(geometry, active);
    return geometry;
  }
  function scaleDistance() {
    const middle = map.getSize().y / 2;
    return map.distance(map.containerPointToLatLng([0, middle]), map.containerPointToLatLng([scaleControl.options.maxWidth, middle]));
  }
  function complete(iterator) {
    let step;
    do { step = iterator.next(); } while (!step.done);
    return step.value;
  }
  function updateLabels() {
    if (!map || !metadata) return;
    const leaves = new Map();
    const collect = (layer, id) => {
      if (layer.eachLayer) layer.eachLayer(child => collect(child, id));
      else if (layer.feature?.kml) leaves.set(layer, id);
    };
    cache.forEach((entry, id) => { if (group.hasLayer(entry.leaf)) collect(entry.leaf, id); });
    if (selected) collect(selected, selected._diskId);
    const distance = scaleDistance();
    const nearby = complete(KmlRendering.polygonLabelIndex([...leaves.keys()].filter(leaf => leaf instanceof L.Polygon), map));
    const siteSize = KmlRendering.siteLabelSize(distance);
    leaves.forEach((id, leaf) => {
      if (KmlRendering.singleCharacterLabel(leaf)) leaf._kmlLabelSize = KmlRendering.polygonLabelSize(leaf, nearby, map, distance);
      KmlRendering.updateLabel(leaf, siteSize, () => selectFeature(id).catch(error => status(error.message)));
    });
    complete(KmlRendering.placeLabels({ displayed: new Set(leaves.keys()) }, { view: map, visible: map.getContainer().getBoundingClientRect(), selectedLeaf: selected }));
  }
  function initializeMap() {
    if (map) { map.invalidateSize(); return; }
    map = L.map('largeMap', { preferCanvas: true, worldCopyJump: true }).setView([-28, 134], 4);
    renderer = new L.GpuCanvas({ padding: .15, geometryCacheSize: 0, geometryCacheVertices: 0, maxResolution: 1 });
    navigation = MapControls.basemaps(map, { initial: 'Satellite', enabled: () => true });
    MapControls.address(map, {
      enabled: () => true,
      getCenter: () => map.getCenter().wrap(),
      fitBounds: (bounds, maxZoom) => map.fitBounds(bounds, { maxZoom, padding: [20, 20], animate: false }),
      renderer,
    });
    fullscreenButton = document.createElement('button');
    fullscreenButton.type = 'button';
    fullscreenButton.className = 'map-fullscreen-toggle';
    fullscreenButton.title = 'Enter fullscreen';
    fullscreenButton.setAttribute('aria-label', fullscreenButton.title);
    fullscreenButton.setAttribute('aria-pressed', 'false');
    fullscreenButton.appendChild(MapControls.icon('Maximize2'));
    fullscreenButton.addEventListener('click', () => setMapFullscreen(!dialog.classList.contains('large-map-fullscreen')));
    navigation.basemapContainer.appendChild(fullscreenButton);
    scaleControl = L.control.scale().addTo(map);
    for (const [selector, icon] of [['.leaflet-control-zoom-in', 'Plus'], ['.leaflet-control-zoom-out', 'Minus']]) {
      map.getContainer().querySelector(selector).replaceChildren(MapControls.icon(icon));
    }
    group = L.featureGroup().addTo(map);
    mapObserver = new ResizeObserver(() => {
      if (!map) return;
      map.getContainer().style.setProperty('--map-controls-height', `${map.getContainer().clientHeight}px`);
      map.invalidateSize({ animate: false });
      refresh(true);
    });
    mapObserver.observe(element('largeMap'));
    map.on('movestart', () => { revision++; });
    map.on('moveend', () => { saveView(); updateLabels(); refresh(); });
    map.on('zoomend', () => {
      cache.forEach(entry => styleGeometry(entry.leaf, false, true));
      if (selected) styleGeometry(selected, true, true);
    });
    map.on('baselayerchange', saveView);
  }
  function setMapFullscreen(active) {
    dialog.classList.toggle('large-map-fullscreen', active);
    fullscreenButton.title = active ? 'Exit fullscreen' : 'Enter fullscreen';
    fullscreenButton.setAttribute('aria-label', fullscreenButton.title);
    fullscreenButton.setAttribute('aria-pressed', String(active));
    fullscreenButton.replaceChildren(MapControls.icon(active ? 'Minimize2' : 'Maximize2'));
    navigation.basemapControl.collapse();
    map.invalidateSize({ animate: false });
    if (!active) fullscreenButton.focus();
    refresh(true);
  }
  async function datasets() {
    const entries = await call('list');
    const select = element('largeDatasets');
    select.querySelectorAll('option').forEach(option => option.remove());
    select.add(new Option('Stored datasets', ''));
    entries.forEach(entry => select.add(new Option(entry.name, entry.id)));
    if (metadata) select.value = metadata.id;
    datasetCount = entries.length;
    element('largeDelete').disabled = busy || !datasetCount;
    return entries;
  }
  async function renderDatasetManager() {
    const entries = await datasets();
    const list = element('largeDatasetList');
    list.replaceChildren();
    if (!entries.length) { list.textContent = 'No stored datasets'; return; }
    entries.forEach(entry => {
      const row = document.createElement('div'); row.className = 'large-dataset-row';
      const name = document.createElement('span'); name.textContent = entry.name;
      const remove = document.createElement('button'); remove.type = 'button'; remove.dataset.dataset = entry.id;
      remove.title = `Delete ${entry.name}`; remove.setAttribute('aria-label', remove.title);
      remove.appendChild(MapControls.icon('Trash2'));
      remove.addEventListener('click', async () => {
        if (busy || !confirm(`Delete the stored dataset "${entry.name}"?`)) return;
        setBusy(true);
        list.querySelectorAll('button').forEach(button => { button.disabled = true; });
        try {
          await call('remove', { dataset: entry.id });
          if (metadata?.id === entry.id) {
            clearSelection(); clearCache(); metadata = null; generation++; revision++; offset = 0;
            element('largeTable').replaceChildren(); element('largeMetrics').textContent = ''; element('largePage').textContent = '0 / 0';
            element('largePrev').disabled = true; element('largeNext').disabled = true;
          }
          try { localStorage.removeItem(`geoeditor-large-view-${entry.id}`); } catch {}
          await renderDatasetManager();
          status(`Deleted ${entry.name}`);
        } catch (error) {
          status(error.message);
          list.querySelectorAll('button').forEach(button => { button.disabled = false; });
        } finally { setBusy(false); }
      });
      row.append(name, remove); list.appendChild(row);
    });
  }
  function saveView() {
    if (!metadata || !map) return;
    try { localStorage.setItem(`geoeditor-large-view-${metadata.id}`, JSON.stringify({ center: [map.getCenter().lat, map.getCenter().lng], zoom: map.getZoom(), technology: element('largeTechnology').value, budget: element('largeBudget').value, includeHidden: element('largeShowHidden').checked, basemap: Object.keys(navigation.basemaps).find(name => map.hasLayer(navigation.basemaps[name])) || 'Satellite' })); } catch {}
  }
  async function activate(value) {
    metadata = value;
    generation++; revision++;
    clearSelection(); clearCache(); offset = 0;
    element('largeBudget').value = String(cacheBudgetForFile(value.sourceBytes));
    element('largeTechnology').querySelectorAll('option').forEach(option => option.remove());
    element('largeTechnology').add(new Option('All technologies', ''));
    const bands = { V: 'NR 850', W: 'NR 850e', Z: 'NR 2600', X: 'NR 2600', C: 'NR 3600', R: 'NR 3700', D: 'NR 26000', P: 'NR 1800', Y: 'NR 2100', U: 'NR 700', F: 'LTE 700', E: 'LTE 1800', J: 'LTE 2100', A: 'LTE 2600', B: 'LTE 2600', H: 'LTE 850e', K: 'LTE 1800', G: 'Concept' };
    value.technology.forEach(code => element('largeTechnology').add(new Option(`${code} · ${bands[code] || 'Unmapped'}`, String(1 << (code.charCodeAt(0) - 65)))));
    element('largeSearch').value = '';
    let view = null;
    try { view = JSON.parse(localStorage.getItem(`geoeditor-large-view-${value.id}`)); } catch {}
    element('largeShowHidden').checked = !!view?.includeHidden;
    if (view) {
      element('largeTechnology').value = view.technology || '';
      if (['4', '8', '16', '32'].includes(view.budget)) element('largeBudget').value = view.budget;
    }
    const base = navigation.basemaps[view?.basemap] || navigation.basemaps.Satellite;
    Object.values(navigation.basemaps).forEach(layer => { if (map.hasLayer(layer) && layer !== base) map.removeLayer(layer); });
    if (!map.hasLayer(base)) base.addTo(map);
    setBusy(false);
    await datasets();
    status(`${value.name} · ${value.count.toLocaleString()} features stored on disk`);
    if (view?.center && Number.isFinite(view.zoom)) map.setView(view.center, view.zoom, { animate: false });
    else map.fitBounds([[value.bounds[1], value.bounds[0]], [value.bounds[3], value.bounds[2]]], { maxZoom: 15, animate: false, padding: [20, 20] });
    refresh(true);
    await renderTable();
  }
  async function renderTable() {
    if (!metadata || busy) return;
    const current = generation;
    const pageOffset = offset;
    const result = await call('page', { offset, ...filter() });
    if (current !== generation || pageOffset !== offset || !dialog.open) return;
    const table = element('largeTable');
    table.replaceChildren();
    const fields = metadata.fields.slice(0, 8);
    const head = table.createTHead().insertRow();
    for (const field of ['#', ...fields]) { const cell = document.createElement('th'); cell.textContent = field; head.appendChild(cell); }
    const body = table.createTBody();
    result.rows.forEach(feature => {
      const row = body.insertRow();
      const action = document.createElement('button');
      action.textContent = String(feature.id + 1);
      action.title = 'Open exact feature';
      action.addEventListener('click', () => selectFeature(feature.id).catch(error => status(error.message)));
      row.insertCell().appendChild(action);
      fields.forEach(field => {
        const cell = row.insertCell();
        const text = String(feature.properties[field] ?? '');
        cell.textContent = text.slice(0, 160);
        cell.title = text.slice(0, 500);
      });
    });
    element('largePage').textContent = `${result.count ? Math.floor(offset / 50) + 1 : 0} / ${Math.ceil(result.count / 50)}`;
    element('largePrev').disabled = offset === 0;
    element('largeNext').disabled = offset + 50 >= result.count;
  }
  async function refresh(force = false) {
    if (!metadata || !dialog.open || busy) return;
    if (force) loadedBounds = null;
    refreshNeeded = true;
    if (refreshing) return;
    refreshing = true;
    try {
      while (refreshNeeded && metadata && dialog.open && !busy) {
        refreshNeeded = false;
        const scaleMeters = scaleControl._getRoundNum(scaleDistance());
        const level = scaleMeters > 10000 ? 'overview' : scaleMeters > 5000 ? 'sites' : scaleMeters > 3000 ? 'detailed' : scaleMeters > 1000 ? 'expanded' : scaleMeters >= 1000 ? 'most' : 'exact';
        if (loadedBounds?.contains(map.getBounds()) && loadedLevel === level) continue;
        const current = generation;
        const viewRevision = revision;
        const bounds = map.getBounds().pad(.12);
        const started = performance.now();
        const known = loadedLevel === level ? [...cache.keys()] : [];
        const result = await call('viewport', { bounds: [bounds.getWest(), Math.max(-90, bounds.getSouth()), bounds.getEast(), Math.min(90, bounds.getNorth())], zoom: map.getZoom(), scaleMeters, budget: budget(), known, ...filter() });
        if (current !== generation || viewRevision !== revision || busy) { refreshNeeded = true; continue; }
        if (loadedLevel !== level) { cache.clear(); cacheBytes = 0; }
        if (result.aggregate) {
          group.clearLayers(); cache.clear(); cacheBytes = 0;
        } else {
          const wanted = new Set(result.features.map(item => item.id));
          const visible = new Set();
          for (const [id, entry] of cache) {
            if (!wanted.has(id) && cacheBytes + result.bytes > budget()) { cache.delete(id); cacheBytes -= entry.cost; }
          }
          for (const item of result.features) {
            let entry = cache.get(item.id);
            if (!entry) {
              if (!item.feature) throw new Error('Geometry cache became invalid. Retry the view.');
              const leaf = createGeometry(item.feature);
              leaf.on('click', () => selectFeature(item.id).catch(error => status(error.message)));
              entry = { leaf, cost: item.cost };
              cacheBytes += item.cost;
            }
            cache.delete(item.id); cache.set(item.id, entry);
            if (selected?._diskId !== item.id) visible.add(entry.leaf);
          }
          group.getLayers().forEach(leaf => { if (!visible.has(leaf)) group.removeLayer(leaf); });
          visible.forEach(leaf => { if (!group.hasLayer(leaf)) group.addLayer(leaf); });
          for (const [id, entry] of cache) {
            if (cacheBytes <= budget()) break;
            if (!wanted.has(id)) { cache.delete(id); cacheBytes -= entry.cost; }
          }
        }
        result.clusters.forEach(cluster => {
          const marker = L.circleMarker([cluster.center[1], cluster.center[0]], { radius: Math.min(24, 5 + Math.log2(cluster.count + 1)), color: '#ffffff', weight: 1, fillColor: '#db2777', fillOpacity: .8, renderer });
          marker.bindTooltip(cluster.count.toLocaleString(), { permanent: false });
          marker.on('click', () => map.fitBounds([[cluster.bounds[1], cluster.bounds[0]], [cluster.bounds[3], cluster.bounds[2]]], { maxZoom: map.getZoom() + 3 }));
          group.addLayer(marker);
        });
        updateLabels();
        loadedBounds = result.aggregate || result.omitted ? null : bounds;
        loadedLevel = level;
        element('largeMetrics').textContent = `${result.count.toLocaleString()} in view · ${result.features.length} ${level} features${result.clusters.length ? ` · ${result.clusters.length} overview groups` : ''}${result.omitted ? ` · ${result.omitted.toLocaleString()} deferred by cache budget` : ''} · ${mib(cacheBytes)} cache · ${Math.round(performance.now() - started)} ms`;
      }
    } catch (error) { if (dialog.open) status(error.message); }
    finally { refreshing = false; }
  }
  async function selectFeature(id) {
    if (busy) return;
    const current = generation;
    const feature = await call('feature', { feature: id, budget: budget() });
    if (current !== generation) return;
    clearSelection();
    clearCache();
    const selectedGroup = createGeometry(feature, true);
    selected = selectedGroup.getLayers()[0];
    selected._diskId = id;
    selected.addTo(map);
    updateLabels();
    const form = document.createElement('div'); form.className = 'popup-form large-feature-editor';
    const heading = document.createElement('h4'); heading.textContent = feature.properties.name || `Feature ${id + 1}`; form.appendChild(heading);
    for (const field of metadata.fields) {
      const label = document.createElement('label'); label.textContent = field;
      const input = document.createElement(field.toLowerCase() === 'description' ? 'textarea' : 'input');
      input.value = feature.properties[field] ?? '';
      input.dataset.field = field;
      label.appendChild(input); form.appendChild(label);
    }
    if (selected instanceof L.Polygon) {
      const label = document.createElement('label'); label.className = 'polygon-fill-toggle';
      const input = document.createElement('input'); input.type = 'checkbox'; input.checked = Number(feature.style?.['fill-opacity'] ?? .25) > 0; input.dataset.filled = 'true';
      label.append(input, 'Filled'); form.appendChild(label);
    }
    for (const [key, name] of [['stroke', 'Outline colour'], ['fill', 'Fill colour']]) {
      const label = document.createElement('label'); label.textContent = name;
      const input = document.createElement('input'); input.type = 'color'; input.value = feature.style?.[key] || '#2563eb'; input.dataset.style = key;
      label.appendChild(input); form.appendChild(label);
    }
    const edit = document.createElement('label');
    const editing = document.createElement('input'); editing.type = 'checkbox';
    editing.addEventListener('change', () => { if (editing.checked) selected?.pm?.enable({ allowSelfIntersection: false }); else selected?.pm?.disable(); });
    edit.append(editing, 'Edit geometry'); form.appendChild(edit);
    const save = document.createElement('button'); save.type = 'button'; save.textContent = 'Save';
    save.addEventListener('click', async () => {
      save.disabled = true;
      try {
        const value = selected.toGeoJSON(false);
        value.properties = { ...feature.properties };
        value.style = { ...(feature.style || {}) };
        form.querySelectorAll('[data-field]').forEach(input => {
          const original = feature.properties[input.dataset.field];
          if (input.value === String(original ?? '')) return;
          if (typeof original === 'number') {
            const number = Number(input.value); if (input.value.trim() && !Number.isFinite(number)) throw new Error('Invalid numeric attribute.');
            value.properties[input.dataset.field] = input.value.trim() ? number : null;
          } else if (typeof original === 'boolean') {
            if (!['true', 'false'].includes(input.value.toLowerCase())) throw new Error('Boolean attributes must be true or false.');
            value.properties[input.dataset.field] = input.value.toLowerCase() === 'true';
          }
          else value.properties[input.dataset.field] = input.value;
        });
        form.querySelectorAll('[data-style]').forEach(input => { value.style[input.dataset.style] = input.value; });
        const filled = form.querySelector('[data-filled]');
        if (filled) value.style['fill-opacity'] = filled.checked ? Number(feature.style?.['fill-opacity']) || .25 : 0;
        await call('update', { feature: id, value });
        clearSelection(); clearCache(); status('Feature saved to disk.');
        refresh(true); await renderTable();
      } catch (error) { status(error.message); save.disabled = false; }
    });
    form.appendChild(save);
    const center = selected.getLatLng ? selected.getLatLng() : selected.getBounds().getCenter();
    map.panTo(center, { animate: false });
    L.popup({ maxWidth: 280 }).setLatLng(center).setContent(form).openOn(map);
    refresh(true);
  }
  async function importFile(file) {
    if (!file || busy) return;
    clearSelection(); clearCache(); metadata = null; generation++;
    element('largeBudget').value = String(cacheBudgetForFile(file.size));
    setBusy(true);
    const started = performance.now();
    try {
      const value = await call('import', { file });
      await activate(value);
      status(`${value.name} · ${value.count.toLocaleString()} features · imported in ${((performance.now() - started) / 1000).toFixed(1)} s`);
    } catch (error) { status(error.name === 'QuotaExceededError' ? 'Not enough browser disk storage.' : error.message); }
    finally { setBusy(false); }
  }
  async function open() {
    dialog.showModal();
    initializeMap();
    if (!navigator.storage?.getDirectory || !isSecureContext) { status('Large-file mode requires OPFS and HTTPS or localhost in a supported browser.'); element('largeUpload').disabled = true; return; }
    try { await call('cleanup'); await datasets(); } catch (error) { status(error.message); }
  }
  element('btnLargeFiles').addEventListener('click', open);
  element('largeUpload').addEventListener('click', () => element('largeInput').click());
  element('largeInput').addEventListener('change', event => { const file = event.target.files[0]; event.target.value = ''; importFile(file); });
  element('largeDatasets').addEventListener('change', async event => {
    if (!event.target.value) return;
    setBusy(true);
    try { await activate(await call('open', { dataset: event.target.value })); } catch (error) { status(error.message); }
    finally { setBusy(false); }
  });
  element('largeDelete').addEventListener('click', async () => {
    try {
      await renderDatasetManager(); element('largeDatasetDlg').showModal();
    } catch (error) { status(error.message); }
  });
  element('largeDatasetClose').addEventListener('click', () => element('largeDatasetDlg').close());
  element('largeFit').addEventListener('click', () => { if (metadata) map.fitBounds([[metadata.bounds[1], metadata.bounds[0]], [metadata.bounds[3], metadata.bounds[2]]], { animate: false, padding: [20, 20], maxZoom: 15 }); });
  element('largeBudget').addEventListener('change', () => { generation++; clearSelection(); clearCache(); saveView(); refresh(true); });
  const changeFilter = () => { generation++; revision++; offset = 0; clearSelection(); clearCache(); saveView(); refresh(true); renderTable().catch(error => status(error.message)); };
  element('largeTechnology').addEventListener('change', changeFilter);
  element('largeShowHidden').addEventListener('change', changeFilter);
  element('largeSearch').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(changeFilter, 250); });
  element('largePrev').addEventListener('click', () => { offset = Math.max(0, offset - 50); renderTable().catch(error => status(error.message)); });
  element('largeNext').addEventListener('click', () => { offset += 50; renderTable().catch(error => status(error.message)); });
  element('largePersist').addEventListener('click', async () => {
    try { status(await navigator.storage.persist() ? 'Persistent storage granted. Keep an exported backup.' : 'Persistent storage was not granted. Keep an exported backup.'); } catch (error) { status(error.message); }
  });
  element('largeExport').addEventListener('click', async () => {
    setBusy(true);
    try {
      const result = await call('export', { format: element('largeFormat').value });
      const file = await result.handle.getFile();
      const url = URL.createObjectURL(file);
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = result.name; anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      status(`Exported ${result.name} · ${mib(result.bytes)}`);
    } catch (error) { status(error.message); }
    finally { setBusy(false); refresh(true); }
  });
  element('largeCancel').addEventListener('click', async () => {
    const previous = metadata?.id; stopWorker(); setBusy(false); status('Operation cancelled.');
    try {
      await call('cleanup');
      if (previous) await activate(await call('open', { dataset: previous }));
      else await datasets();
    } catch (error) { status(error.message); }
  });
  element('largeClose').addEventListener('click', () => dialog.close());
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !dialog.classList.contains('large-map-fullscreen')) return;
    event.preventDefault();
    setMapFullscreen(false);
  });
  dialog.addEventListener('cancel', event => {
    if (!dialog.classList.contains('large-map-fullscreen')) return;
    event.preventDefault();
    setMapFullscreen(false);
  });
  dialog.addEventListener('close', () => { saveView(); clearTimeout(timer); stopWorker(); clearSelection(); clearCache(); mapObserver?.disconnect(); mapObserver = null; map?.remove(); map = null; navigation = null; fullscreenButton = null; dialog.classList.remove('large-map-fullscreen'); group = null; renderer = null; metadata = null; setBusy(false); });
  window.__largeFileMode = { open, importFile, call, selectFeature, refresh, cacheBudgetForFile, get map() { return map; }, get metadata() { return metadata; }, get metrics() { return { cacheBytes, cacheEntries: cache.size, loaded: group?.getLayers().length || 0, budget: budget() }; } };
})();