(() => {
  'use strict';
  const RECORD_BYTES = 80;
  const BLOCK_SIZE = 256;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const emptyBounds = () => [Infinity, Infinity, -Infinity, -Infinity];
  const extend = (target, bounds) => {
    target[0] = Math.min(target[0], bounds[0]); target[1] = Math.min(target[1], bounds[1]);
    target[2] = Math.max(target[2], bounds[2]); target[3] = Math.max(target[3], bounds[3]);
  };
  const intersects = (first, second) => first[0] <= second[2] && first[2] >= second[0] && first[1] <= second[3] && first[3] >= second[1];
  function geometryInfo(geometry) {
    const bounds = emptyBounds();
    let vertices = 0;
    const visit = coordinates => {
      if (typeof coordinates[0] === 'number') {
        if (!Number.isFinite(coordinates[0]) || !Number.isFinite(coordinates[1]) || Math.abs(coordinates[0]) > 180 || Math.abs(coordinates[1]) > 90) throw new Error('Invalid longitude or latitude.');
        extend(bounds, [coordinates[0], coordinates[1], coordinates[0], coordinates[1]]);
        vertices++;
      } else coordinates.forEach(visit);
    };
    visit(geometry.coordinates);
    if (!vertices) throw new Error('Empty geometry.');
    return { bounds, vertices };
  }
  class PackedStore {
    static async root() {
      if (!navigator.storage?.getDirectory) throw new Error('OPFS requires a supported browser and HTTPS or localhost.');
      return (await navigator.storage.getDirectory()).getDirectoryHandle('geoeditor-large-files', { create: true });
    }
    static async list() {
      const entries = [];
      for await (const [id, entry] of await this.root()) {
        if (entry.kind !== 'directory') continue;
        try {
          const meta = JSON.parse(await (await (await entry.getFileHandle('metadata')).getFile()).text());
          if (meta.complete && meta.version === 1) {
            const { blocks, folders, ...summary } = meta;
            entries.push({ ...summary, id, folderCount: folders?.length || 0 });
          }
        } catch {}
      }
      return entries.sort((first, second) => second.created.localeCompare(first.created));
    }
    static async remove(id) { await (await this.root()).removeEntry(id, { recursive: true }); }
    static async cleanup() {
      for await (const [id, entry] of await this.root()) {
        if (entry.kind !== 'directory') continue;
        let access;
        let incomplete = false;
        try {
          access = await (await entry.getFileHandle('metadata')).createSyncAccessHandle();
          const bytes = new Uint8Array(access.getSize());
          access.read(bytes, { at: 0 });
          incomplete = !bytes.length || JSON.parse(decoder.decode(bytes)).complete === false;
        } catch {} finally { access?.close(); }
        if (incomplete) await this.remove(id).catch(() => {});
      }
      return true;
    }
    static async open(id, create = false) {
      const directory = await (await this.root()).getDirectoryHandle(id, { create });
      const store = new PackedStore();
      store.id = id;
      store.directory = directory;
      store.files = {};
      try {
        for (const name of ['features', 'preview', 'attributes', 'index', 'metadata']) {
          const file = await directory.getFileHandle(name, { create });
          if (!file.createSyncAccessHandle) throw new Error('This browser does not support worker OPFS access handles.');
          store.files[name] = await file.createSyncAccessHandle();
        }
        store.meta = create ? { version: 1, id, created: new Date().toISOString(), complete: false, count: 0, bounds: emptyBounds(), blocks: [], fields: [], technology: [] }
          : JSON.parse(decoder.decode(store.readBytes('metadata', 0, store.files.metadata.getSize())));
        return store;
      } catch (error) { store.close(); throw error; }
    }
    readBytes(name, offset, length) {
      const bytes = new Uint8Array(length);
      let completed = 0;
      while (completed < length) {
        const count = this.files[name].read(bytes.subarray(completed), { at: offset + completed });
        if (!count) throw new Error('Incomplete OPFS record.');
        completed += count;
      }
      return bytes;
    }
    writeBytes(name, bytes, offset = this.files[name].getSize()) {
      let completed = 0;
      while (completed < bytes.length) {
        const count = this.files[name].write(bytes.subarray(completed), { at: offset + completed });
        if (!count) throw new Error('OPFS write made no progress.');
        completed += count;
      }
      return offset;
    }
    writeJson(name, value) {
      const bytes = encoder.encode(JSON.stringify(value));
      if (bytes.length > 16 * 1024 * 1024) throw new Error('A single feature exceeds the 16 MiB safety limit.');
      return { offset: this.writeBytes(name, bytes), length: bytes.length };
    }
    append(feature, preview, technology = 0) {
      const id = this.meta.count++;
      const info = geometryInfo(feature.geometry);
      const full = this.writeJson('features', feature);
      const low = this.writeJson('preview', preview);
      const attributes = this.writeJson('attributes', feature.properties);
      const bytes = new Uint8Array(RECORD_BYTES);
      const view = new DataView(bytes.buffer);
      info.bounds.forEach((value, index) => view.setFloat64(index * 8, value, true));
      view.setFloat64(32, full.offset, true); view.setUint32(40, full.length, true);
      view.setUint32(44, info.vertices, true);
      view.setFloat64(48, low.offset, true); view.setUint32(56, low.length, true);
      view.setUint32(60, geometryInfo(preview.geometry).vertices, true);
      view.setFloat64(64, attributes.offset, true); view.setUint32(72, attributes.length, true);
      view.setUint32(76, technology, true);
      this.writeBytes('index', bytes, id * RECORD_BYTES);
      const blockIndex = Math.floor(id / BLOCK_SIZE);
      if (!this.meta.blocks[blockIndex]) this.meta.blocks[blockIndex] = emptyBounds();
      extend(this.meta.blocks[blockIndex], info.bounds);
      extend(this.meta.bounds, info.bounds);
      return id;
    }
    record(id) {
      if (!Number.isInteger(id) || id < 0 || id >= this.meta.count) throw new Error('Unknown feature.');
      return new DataView(this.readBytes('index', id * RECORD_BYTES, RECORD_BYTES).buffer);
    }
    feature(id, preview = false) {
      const view = this.record(id);
      return JSON.parse(decoder.decode(this.readBytes(preview ? 'preview' : 'features', view.getFloat64(preview ? 48 : 32, true), view.getUint32(preview ? 56 : 40, true))));
    }
    update(id, feature, preview, technology) {
      const original = this.record(id);
      const info = geometryInfo(feature.geometry);
      const full = this.writeJson('features', feature);
      const low = this.writeJson('preview', preview);
      const attributes = this.writeJson('attributes', feature.properties);
      info.bounds.forEach((value, index) => original.setFloat64(index * 8, value, true));
      original.setFloat64(32, full.offset, true); original.setUint32(40, full.length, true);
      original.setUint32(44, info.vertices, true);
      original.setFloat64(48, low.offset, true); original.setUint32(56, low.length, true);
      original.setUint32(60, geometryInfo(preview.geometry).vertices, true);
      original.setFloat64(64, attributes.offset, true); original.setUint32(72, attributes.length, true);
      if (technology !== undefined) original.setUint32(76, technology, true);
      this.writeBytes('index', new Uint8Array(original.buffer), id * RECORD_BYTES);
      extend(this.meta.blocks[Math.floor(id / BLOCK_SIZE)], info.bounds);
      extend(this.meta.bounds, info.bounds);
      this.finish();
    }
    attributes(id, view = this.record(id), base = 0) {
      return JSON.parse(decoder.decode(this.readBytes('attributes', view.getFloat64(base + 64, true), view.getUint32(base + 72, true))));
    }
    async scan({ bounds, technology = null, search = '', includeHidden = false } = {}, visit) {
      search = search.toLocaleLowerCase();
      for (let block = 0; block < this.meta.blocks.length; block++) {
        if (bounds && !intersects(bounds, this.meta.blocks[block])) continue;
        const start = block * BLOCK_SIZE;
        const length = Math.min(BLOCK_SIZE, this.meta.count - start);
        const view = new DataView(this.readBytes('index', start * RECORD_BYTES, length * RECORD_BYTES).buffer);
        for (let index = 0; index < length; index++) {
          const base = index * RECORD_BYTES;
          if (!includeHidden && view.getUint32(base + 76, true) >>> 31) continue;
          const featureBounds = [0, 8, 16, 24].map(offset => view.getFloat64(base + offset, true));
          if (bounds && !intersects(bounds, featureBounds)) continue;
          if (technology !== null && !(view.getUint32(base + 76, true) & technology)) continue;
          const id = start + index;
          if (search && !Object.values(this.attributes(id, view, base)).some(value => String(value ?? '').toLocaleLowerCase().includes(search))) continue;
          if (visit({ id, bounds: featureBounds, bytes: view.getUint32(base + 40, true), vertices: view.getUint32(base + 44, true), previewBytes: view.getUint32(base + 56, true), previewVertices: view.getUint32(base + 60, true) }) === false) return;
        }
        if (block % 16 === 0) await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    finish(metadata = {}) {
      Object.assign(this.meta, metadata, { complete: true });
      const bytes = encoder.encode(JSON.stringify(this.meta));
      this.files.metadata.truncate(0);
      this.writeBytes('metadata', bytes, 0);
      Object.values(this.files).forEach(file => file.flush());
      return this.meta;
    }
    close() { Object.values(this.files || {}).forEach(file => { try { file.close(); } catch {} }); this.files = {}; }
  }
  globalThis.PackedStore = PackedStore;
})();