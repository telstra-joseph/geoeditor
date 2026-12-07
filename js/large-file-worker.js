'use strict';
importScripts('../lib/sax.js', '../lib/fflate.js', '../lib/turf.min.js', 'import-core.js', 'export-core.js', 'opfs-store.js');

let store = null;
let sequence = Promise.resolve();
const MAX_FRAGMENT = 8 * 1024 * 1024;
const MAX_METADATA = 32 * 1024 * 1024;
const escapeXml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const digitMask = code => 1 << (code.charCodeAt(0) - 65);
const cellDigit = name => /^[A-Z0-9]{4}([A-Z])[A-Z0-9]*\d[A-Z0-9]*$/.exec(name)?.[1];
const intersect = (first, second) => first[0] <= second[2] && first[2] >= second[0] && first[1] <= second[3] && first[3] >= second[1];

function simplifyPreview(feature, tolerance = .0005) {
  if (!/Line|Polygon/.test(feature.geometry.type)) return feature;
  try {
    return turf.simplify(feature, { tolerance, highQuality: false });
  } catch {
    return feature;
  }
}

async function readKml(file, consume, progress) {
  const reader = file.stream().getReader();
  const decoder = new TextDecoder();
  let processed = 0;
  let yielded = performance.now();
  let documents = 0;
  let unzipError = null;
  const zipped = /\.(kmz|zip)$/i.test(file.name);
  const unzip = zipped ? new fflate.Unzip(entry => {
    if (!/\.kml$/i.test(entry.name)) return;
    if (++documents > 1) throw new Error('Large-file mode currently requires exactly one KML document per archive.');
    entry.ondata = (error, data, final) => {
      if (error) { unzipError = error; return; }
      for (let offset = 0; offset < data.length; offset += 64 * 1024) consume(decoder.decode(data.subarray(offset, offset + 64 * 1024), { stream: true }));
      if (final) consume(decoder.decode());
    };
    entry.start();
  }) : null;
  unzip?.register(fflate.UnzipInflate);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunkSize = zipped ? 4096 : 64 * 1024;
      for (let offset = 0; offset < value.length; offset += chunkSize) {
        const chunk = value.subarray(offset, offset + chunkSize);
        if (unzip) unzip.push(chunk, false);
        else consume(decoder.decode(chunk, { stream: true }));
        if (unzipError) throw unzipError;
      }
      processed += value.length;
      progress(processed / Math.max(1, file.size));
      if (performance.now() - yielded >= 12) { await new Promise(resolve => setTimeout(resolve, 0)); yielded = performance.now(); }
    }
    if (unzip) {
      unzip.push(new Uint8Array(), true);
      if (!documents) throw new Error('No KML document in archive.');
      if (unzipError) throw unzipError;
    } else consume(decoder.decode());
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

async function importKml(file, notify) {
  if (!/\.(kml|kmz|zip)$/i.test(file.name)) throw new Error('Large-file mode accepts KML and single-document KMZ files.');
  const styles = new Map();
  const folders = [];
  const sites = new Map();
  const folderCodes = new Map();
  const namespaces = new Map([['xmlns', 'http://www.opengis.net/kml/2.2']]);
  let metadataSize = 0;
  let title = file.name.replace(/\.[^.]*$/, '');
  let technology = 0;
  const fields = new Set();
  const types = {};
  const budgetMetadata = size => {
    metadataSize += size;
    if (metadataSize > MAX_METADATA) throw new Error('KML styles and folder metadata exceed the 32 MiB safety limit.');
  };
  async function walk(pass, emit) {
    const parser = sax.parser(true);
    const frames = [];
    const folderIds = [];
    let folderCount = 0;
    let capture = null;
    let placemarkDepth = 0;
    let placemarkName = '';
    let rootSeen = false;
    const append = value => {
      if (!capture) return;
      capture.size += value.length * 2;
      if (capture.size > MAX_FRAGMENT) throw new Error('A KML placemark or style exceeds the 8 MiB parsing limit. Split oversized geometries before importing.');
      capture.parts.push(value);
    };
    parser.ondoctype = () => { throw new Error('KML documents containing a DOCTYPE are not supported.'); };
    parser.onopentag = node => {
      const local = node.name.split(':').at(-1);
      if (!rootSeen) { if (local !== 'kml') throw new Error('Not a KML document.'); rootSeen = true; }
      if (frames.length >= 128) throw new Error('KML nesting exceeds the safety limit.');
      if (pass === 1) Object.entries(node.attributes).filter(([key]) => key === 'xmlns' || key.startsWith('xmlns:')).forEach(([key, value]) => namespaces.set(key, value));
      if (local === 'Folder') {
        const id = `folder-${folderCount++}`;
        if (pass === 1) { folders.push({ id, parentId: folderIds.at(-1) || null, name: 'Untitled folder', visible: true }); budgetMetadata(96); }
        folderIds.push(id);
      }
      if (local === 'Placemark') { placemarkDepth = frames.length + 1; placemarkName = ''; }
      if (!capture && ((pass === 2 && local === 'Placemark') || (pass === 1 && !placemarkDepth && ['Style', 'StyleMap'].includes(local) && node.attributes.id))) {
        capture = { depth: frames.length + 1, parts: [], size: 0, id: node.attributes.id, kind: local };
      }
      append(`<${node.name}${Object.entries(node.attributes).map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('')}>`);
      frames.push({ local, text: '' });
    };
    const text = value => {
      append(escapeXml(value));
      const frame = frames.at(-1);
      if (frame && ['name', 'visibility'].includes(frame.local)) frame.text = (frame.text + value).slice(0, 2048);
    };
    parser.ontext = text;
    parser.oncdata = text;
    parser.onclosetag = name => {
      const frame = frames.at(-1);
      const parent = frames.at(-2);
      append(`</${name}>`);
      if (frame.local === 'name' && parent?.local === 'Placemark') placemarkName = frame.text.trim().toUpperCase();
      if (pass === 1 && parent?.local === 'Document' && frame.local === 'name' && frames.length <= 3) title = frame.text.trim() || title;
      if (pass === 1 && parent?.local === 'Folder') {
        const folder = folders[Number(folderIds.at(-1).slice(7))];
        if (frame.local === 'name') { folder.name = frame.text.trim() || folder.name; budgetMetadata(frame.text.length * 2); }
        if (frame.local === 'visibility') folder.visible = frame.text.trim() !== '0';
      }
      if (capture?.depth === frames.length) {
        const completed = capture;
        capture = null;
        const xml = completed.parts.join('');
        if (pass === 1) { budgetMetadata(completed.size); styles.set(completed.id, xml); }
        else emit(xml, [...folderIds]);
      }
      if (frame.local === 'Placemark') {
        if (pass === 1) {
          const code = cellDigit(placemarkName);
          if (code) {
            const mask = digitMask(code);
            technology |= mask;
            const site = placemarkName.slice(0, 4);
            if (!sites.has(site)) budgetMetadata(48);
            sites.set(site, (sites.get(site) || 0) | mask);
            const folder = folderIds.at(-1);
            if (folder) folderCodes.set(folder, (folderCodes.get(folder) || 0) | mask);
          }
        }
        placemarkDepth = 0;
      }
      if (frame.local === 'Folder') folderIds.pop();
      frames.pop();
    };
    await readKml(file, chunk => parser.write(chunk), fraction => notify({ stage: pass === 1 ? 'Indexing KML styles and folders' : 'Writing geometry to OPFS', fraction: (pass - 1 + fraction) / 2 }));
    parser.close();
    if (!rootSeen) throw new Error('Empty KML document.');
  }
  await walk(1);
  const hiddenFolders = new Set(folders.filter(folder => !folder.visible).map(folder => folder.id));
  const wrapper = [...namespaces].map(([key, value]) => ` ${key}="${escapeXml(value)}"`).join('');
  const xmlParser = new DOMParser({ onError(level) { if (level !== 'warning') throw new Error('Invalid KML placemark.'); } });
  const references = document => [...document.getElementsByTagName('*')].filter(node => node.localName === 'styleUrl').map(node => node.textContent.trim()).filter(value => value.startsWith('#')).map(value => value.slice(1));
  const id = crypto.randomUUID();
  let created = null;
  try {
    created = await PackedStore.open(id, true);
    await walk(2, (fragment, folderIds) => {
      const document = xmlParser.parseFromString(`<kml${wrapper}><Document>${fragment}</Document></kml>`, 'text/xml');
      const needed = new Set();
      const pending = references(document);
      while (pending.length) {
        const key = pending.pop();
        if (needed.has(key) || !styles.has(key)) continue;
        if (needed.size >= 128) throw new Error('KML style reference chain exceeds the safety limit.');
        needed.add(key);
        pending.push(...references(xmlParser.parseFromString(`<kml${wrapper}>${styles.get(key)}</kml>`, 'text/xml')));
      }
      const converted = toGeoJSON.kml(xmlParser.parseFromString(`<kml${wrapper}><Document>${[...needed].map(key => styles.get(key)).join('')}${fragment}</Document></kml>`, 'text/xml'));
      const prepared = ImportCore.prepare(converted, 'kml');
      for (const feature of prepared.features) {
        feature.kml = { folderIds };
        for (const [field, value] of Object.entries(feature.properties)) {
          if (!fields.has(field)) { budgetMetadata(field.length * 2 + 32); fields.add(field); }
          if (value !== null && value !== '') {
            const type = typeof value;
            types[field] = !types[field] || types[field] === type ? type : 'string';
          }
        }
        const name = String(feature.properties.name || '').trim().toUpperCase();
        const code = cellDigit(name);
        const mask = code ? digitMask(code) : sites.get(name) || (name.length <= 4 ? folderCodes.get([...folderIds].reverse().find(folder => folderCodes.has(folder))) : 0) || 0;
        let preview = simplifyPreview(feature);
        preview = { ...preview, properties: { name: feature.properties.name ?? '' } };
        const hidden = folderIds.some(folder => hiddenFolders.has(folder)) || feature.style.visibility === false || String(feature.style.visibility) === '0';
        created.append(feature, preview, hidden ? mask | 0x80000000 : mask);
      }
    });
    if (!created.meta.count) throw new Error('No supported geometry found in KML.');
    created.finish({ name: title, fields: [...fields], types, folders, technology: Array.from({ length: 26 }, (_, index) => String.fromCharCode(index + 65)).filter(code => technology & digitMask(code)), source: file.name, sourceBytes: file.size });
    return created;
  } catch (error) {
    created?.close();
    await PackedStore.remove(id).catch(() => {});
    throw error;
  }
}

async function queryViewport(options) {
  const ids = [];
  const known = new Set(options.known || []);
  const clusters = new Map();
  let count = 0;
  let bytes = 0;
  let vertices = 0;
  const scale = options.scaleMeters;
  const level = Number.isFinite(scale) && scale > 0
    ? scale > 10000 ? 'overview' : scale > 5000 ? 'sites' : scale > 3000 ? 'detailed' : scale > 1000 ? 'expanded' : scale >= 1000 ? 'most' : 'exact'
    : options.zoom < 7 ? 'overview' : options.zoom < 13 ? 'sites' : 'exact';
  const aggregate = level === 'overview';
  const geometryFirst = level === 'expanded' || level === 'most' || level === 'exact';
  const preview = level === 'sites';
  const limit = { overview: 0, sites: 500, detailed: 1500, expanded: Infinity, most: Infinity, exact: Infinity }[level];
  const vertexLimit = { overview: 0, sites: 40000, detailed: 100000, expanded: Infinity, most: Infinity, exact: Infinity }[level];
  const budget = Math.max(1024 * 1024, Math.min(64 * 1024 * 1024, options.budget || 8 * 1024 * 1024));
  const encoder = new TextEncoder();
  const takeGeometry = record => {
    if (budget - bytes < 2048 || record.bytes * 3 + record.vertices * 64 + 2048 > budget) return;
    const original = store.feature(record.id);
    let feature = { ...original, properties: { name: original.properties.name ?? '' } };
    if (level === 'expanded') feature = simplifyPreview(feature, .0001);
    if (level === 'most') feature = simplifyPreview(feature, .00002);
    let vertexCount = 0;
    turf.coordEach(feature, () => { vertexCount++; });
    const estimate = encoder.encode(JSON.stringify(feature)).byteLength * 3 + vertexCount * 64 + 2048;
    if (bytes + estimate > budget) return;
    bytes += estimate;
    vertices += vertexCount;
    ids.push({ id: record.id, cost: estimate, ...(known.has(record.id) ? {} : { feature }) });
  };
  await store.scan(options, record => {
    count++;
    if (geometryFirst) {
      if (record.vertices > 1) takeGeometry(record);
      return;
    }
    const estimate = (preview ? record.previewBytes : record.bytes) * 3 + (preview ? record.previewVertices : record.vertices) * 64 + 2048;
    const vertexCount = preview ? record.previewVertices : record.vertices;
    if (!aggregate && bytes + estimate <= budget && vertices + vertexCount <= vertexLimit && ids.length < limit) {
      bytes += estimate;
      vertices += vertexCount;
      ids.push({ id: record.id, cost: estimate });
      return;
    }
    const center = [(record.bounds[0] + record.bounds[2]) / 2, (record.bounds[1] + record.bounds[3]) / 2];
    const [west, south, east, north] = options.bounds;
    const column = Math.max(0, Math.min(15, Math.floor((center[0] - west) / Math.max(.000001, east - west) * 16)));
    const row = Math.max(0, Math.min(15, Math.floor((center[1] - south) / Math.max(.000001, north - south) * 16)));
    const key = `${column}:${row}`;
    const cluster = clusters.get(key) || { count: 0, center: [0, 0], bounds: [Infinity, Infinity, -Infinity, -Infinity] };
    cluster.count++;
    cluster.center[0] += center[0]; cluster.center[1] += center[1];
    cluster.bounds = [Math.min(cluster.bounds[0], record.bounds[0]), Math.min(cluster.bounds[1], record.bounds[1]), Math.max(cluster.bounds[2], record.bounds[2]), Math.max(cluster.bounds[3], record.bounds[3])];
    clusters.set(key, cluster);
  });
  if (geometryFirst) await store.scan(options, record => {
    if (record.vertices <= 1) takeGeometry(record);
  });
  return {
    count, aggregate, level, bytes,
    omitted: geometryFirst ? count - ids.length : 0,
    clusters: [...clusters.values()].map(cluster => ({ ...cluster, center: cluster.center.map(value => value / cluster.count) })),
    features: geometryFirst ? ids : ids.map(record => {
      if (known.has(record.id)) return { ...record };
      let feature = store.feature(record.id, preview);
      if (level === 'detailed' || level === 'most') {
        feature = simplifyPreview(feature, level === 'detailed' ? .0001 : .00002);
        feature = { ...feature, properties: { name: feature.properties.name ?? '' } };
      }
      return { ...record, feature };
    }),
  };
}

const summary = metadata => {
  const { folders, blocks, ...result } = metadata;
  return { ...result, folderCount: metadata.folderCount ?? (folders?.length || 0) };
};

async function exportDataset(format, notify) {
  if (!['geojson', 'csv', 'kml', 'kmz'].includes(format)) throw new Error('Unsupported streaming export format.');
  const handle = await store.directory.getFileHandle('export', { create: true });
  const access = await handle.createSyncAccessHandle();
  access.truncate(0);
  let position = 0;
  const encoder = new TextEncoder();
  const writeBytes = bytes => {
    let completed = 0;
    while (completed < bytes.length) {
      const written = access.write(bytes.subarray(completed), { at: position });
      if (!written) throw new Error('Export write made no progress.');
      completed += written; position += written;
    }
  };
  let zip = null;
  let entry = null;
  if (format === 'kmz') {
    zip = new fflate.Zip((error, bytes) => { if (error) throw error; writeBytes(bytes); });
    entry = new fflate.ZipDeflate('doc.kml', { level: 1 });
    zip.add(entry);
  }
  const write = value => {
    const bytes = encoder.encode(value);
    for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
      const chunk = bytes.subarray(offset, offset + 64 * 1024);
      if (entry) entry.push(chunk, false); else writeBytes(chunk);
    }
  };
  try {
    const layer = { fields: store.meta.fields, name: store.meta.name, color: '#2563eb', features: [] };
    let csvHeader = '';
    if (format === 'geojson') write('{"type":"FeatureCollection","features":[');
    else if (format === 'csv') { csvHeader = (await ExportCore.generate({ layer, format: 'csv', base: 'export' })).files[0].data; write(csvHeader); }
    else write(`<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${escapeXml(store.meta.name)}</name>`);
    const folderMap = new Map((store.meta.folders || []).map(folder => [folder.id, folder]));
    let openFolders = [];
    for (let id = 0; id < store.meta.count; id++) {
      const feature = store.feature(id);
      if (format === 'geojson') write((id ? ',' : '') + JSON.stringify(feature));
      else if (format === 'csv') {
        layer.features = [feature];
        write((await ExportCore.generate({ layer, format: 'csv', base: 'export' })).files[0].data.slice(csvHeader.length));
      } else {
        const path = (feature.kml?.folderIds || []).filter(folder => folderMap.has(folder));
        let shared = 0;
        while (shared < path.length && path[shared] === openFolders[shared]) shared++;
        for (let index = shared; index < openFolders.length; index++) write('</Folder>');
        for (const folderId of path.slice(shared)) {
          const folder = folderMap.get(folderId);
          write(`<Folder><name>${escapeXml(folder.name)}</name><visibility>${folder.visible ? 1 : 0}</visibility>`);
        }
        openFolders = path;
        layer.features = [feature];
        const xml = (await ExportCore.generate({ layer, format: 'kml', base: 'export' })).files[0].data;
        const document = new DOMParser().parseFromString(xml, 'text/xml');
        const placemark = document.getElementsByTagName('Placemark')[0];
        const style = document.getElementsByTagName('Style')[0];
        style.removeAttribute('id');
        const reference = placemark.getElementsByTagName('styleUrl')[0];
        if (reference) reference.parentNode.removeChild(reference);
        placemark.appendChild(style);
        write(new XMLSerializer().serializeToString(placemark));
      }
      if (id % 128 === 0) { notify({ stage: 'Writing export to disk', fraction: (id + 1) / store.meta.count }); await new Promise(resolve => setTimeout(resolve, 0)); }
    }
    if (format === 'geojson') write(']}');
    else if (format !== 'csv') { openFolders.forEach(() => write('</Folder>')); write('</Document></kml>'); }
    if (entry) { entry.push(new Uint8Array(), true); zip.end(); }
    access.flush();
  } finally { access.close(); }
  return { handle, name: `${store.meta.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')}.${format}`, bytes: position };
}

async function command(message) {
  const { action } = message;
  if (action === 'list') return (await PackedStore.list()).map(summary);
  if (action === 'cleanup') return PackedStore.cleanup();
  if (action === 'close') { store?.close(); store = null; return true; }
  if (action === 'remove') { if (store?.id === message.dataset) { store.close(); store = null; } await PackedStore.remove(message.dataset); return true; }
  if (action === 'import') {
    store?.close(); store = null;
    store = await importKml(message.file, progress => postMessage({ id: message.id, progress }));
    return summary(store.meta);
  }
  if (action === 'open') { store?.close(); store = await PackedStore.open(message.dataset); return summary(store.meta); }
  if (!store) throw new Error('Open a dataset first.');
  if (action === 'viewport') return queryViewport(message);
  if (action === 'feature') {
    const record = store.record(message.feature);
    if (record.getUint32(40, true) * 3 + record.getUint32(44, true) * 64 > (message.budget || 16 * 1024 * 1024)) throw new Error('This feature exceeds the exact-edit memory budget.');
    return store.feature(message.feature);
  }
  if (action === 'update') {
    const feature = message.value;
    const name = String(feature.properties.name || '').trim().toUpperCase();
    const code = cellDigit(name);
    const record = store.record(message.feature);
    const technology = code ? (record.getUint32(76, true) & 0x80000000) | digitMask(code) : undefined;
    const preview = simplifyPreview(feature);
    store.update(message.feature, feature, { ...preview, properties: { name: feature.properties.name ?? '' } }, technology);
    return true;
  }
  if (action === 'export') return exportDataset(message.format, progress => postMessage({ id: message.id, progress }));
  if (action === 'page') {
    const rows = [];
    let count = 0;
    await store.scan(message, record => {
      if (count >= message.offset && rows.length < 50) rows.push({ id: record.id, properties: store.attributes(record.id) });
      count++;
    });
    return { rows, count };
  }
  throw new Error('Unknown large-file operation.');
}

const ready = import('../lib/xmldom.mjs').then(xml => { self.DOMParser = xml.DOMParser; self.XMLSerializer = xml.XMLSerializer; importScripts('../lib/togeojson.js'); });
self.onmessage = event => {
  const message = event.data;
  sequence = sequence.catch(() => {}).then(async () => {
    try { await ready; postMessage({ id: message.id, result: await command(message) }); }
    catch (error) { postMessage({ id: message.id, error: error.message || String(error) }); }
  });
};