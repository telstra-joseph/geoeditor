(() => {
  'use strict';

  const geometryTypes = ['', 'Point', 'LineString', 'Polygon', 'MultiPoint', 'MultiLineString', 'MultiPolygon', 'GeometryCollection'];
  const envelopeBytes = [0, 32, 48, 48, 64];
  const quote = name => `"${name.replace(/"/g, '""')}"`;

  function readGeometry(blob, srs, project) {
    if (!(blob instanceof Uint8Array) || blob.length < 8 || blob[0] !== 71 || blob[1] !== 80 || blob[2] !== 0) {
      throw new Error('Invalid GeoPackage geometry header.');
    }
    const flags = blob[3];
    const envelope = envelopeBytes[(flags >> 1) & 7];
    if (flags & 0xe0 || envelope === undefined) throw new Error('Unsupported GeoPackage geometry encoding.');
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    if (view.getInt32(4, !!(flags & 1)) !== srs) throw new Error('Geometry CRS does not match the layer CRS.');
    let offset = 8 + envelope;
    if (offset > view.byteLength) throw new Error('Truncated GeoPackage geometry envelope.');
    const need = bytes => {
      if (bytes > view.byteLength - offset) throw new Error('Truncated GeoPackage geometry.');
    };
    const uint = little => {
      need(4);
      const value = view.getUint32(offset, little);
      offset += 4;
      return value;
    };
    const sequence = (little, minBytes, read) => {
      const count = uint(little);
      need(count * minBytes);
      return Array.from({ length: count }, read);
    };
    function wkb(depth, expected) {
      if (depth > 32) throw new Error('GeoPackage geometry collections are nested too deeply.');
      need(1);
      const order = view.getUint8(offset++);
      if (order > 1) throw new Error('Invalid GeoPackage geometry byte order.');
      const little = order === 1;
      const code = uint(little);
      const dimensions = Math.floor(code / 1000);
      const type = code % 1000;
      if (!geometryTypes[type] || dimensions > 3 || (expected && type !== expected)) {
        throw new Error(`Unsupported GeoPackage geometry type (${code}).`);
      }
      const hasZ = dimensions === 1 || dimensions === 3;
      const size = 8 * (2 + Number(hasZ) + Number(dimensions >= 2));
      const point = () => {
        need(size);
        const x = view.getFloat64(offset, little);
        const y = view.getFloat64(offset + 8, little);
        const z = hasZ ? view.getFloat64(offset + 16, little) : undefined;
        offset += size;
        if (type === 1 && Number.isNaN(x) && Number.isNaN(y)) return null;
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('GeoPackage contains non-finite coordinates.');
        const coordinates = project([x, y]);
        if (!Number.isFinite(coordinates[0]) || !Number.isFinite(coordinates[1]) || Math.abs(coordinates[0]) > 180 || Math.abs(coordinates[1]) > 90) {
          throw new Error('GeoPackage coordinates could not be converted to longitude/latitude.');
        }
        if (Number.isFinite(z)) coordinates.push(z);
        return coordinates;
      };
      const points = () => sequence(little, size, point);
      let coordinates;
      if (type === 1) coordinates = point();
      else if (type === 2) coordinates = points();
      else if (type === 3) coordinates = sequence(little, 4, points);
      else {
        const children = sequence(little, 5, () => wkb(depth + 1, type === 7 ? null : type - 3)).filter(Boolean);
        if (type === 7) return children.length ? { type: 'GeometryCollection', geometries: children } : null;
        coordinates = children.map(child => child.coordinates);
      }
      return coordinates?.length ? { type: geometryTypes[type], coordinates } : null;
    }
    const geometry = wkb(0);
    if (offset !== view.byteLength) throw new Error('Unexpected data after GeoPackage geometry.');
    return flags & 0x10 ? null : geometry;
  }

  function projection(db, srs, proj4, hasWkt2) {
    const row = db.exec(`SELECT organization, organization_coordsys_id, definition${hasWkt2 ? ', definition_12_063' : ''} FROM gpkg_spatial_ref_sys WHERE srs_id = ?`, [srs])[0]?.values[0];
    if (!row || srs === 0 || srs === -1) throw new Error(`Undefined spatial reference (${srs}).`);
    const [organization, code, definition, wkt2] = row;
    if (String(organization).toUpperCase() === 'EPSG' && code === 4326) return point => point;
    const authority = `${String(organization).toUpperCase()}:${code}`;
    for (const source of [proj4.defs(authority), wkt2, definition]) {
      if (!source || String(source).toLowerCase() === 'undefined') continue;
      try {
        const transform = proj4(source, 'EPSG:4326');
        return point => transform.forward(point);
      } catch {
        // Try the legacy definition if this CRS's WKT2 cannot be parsed.
      }
    }
    throw new Error(`Unsupported spatial reference (${authority}). Reproject this layer to EPSG:4326 and try again.`);
  }

  function attribute(value) {
    if (typeof value === 'bigint') {
      const number = Number(value);
      return Number.isSafeInteger(number) ? number : String(value);
    }
    if (value instanceof Uint8Array) return '0x' + Array.from(value, byte => byte.toString(16).padStart(2, '0')).join('');
    return value;
  }

  function* read(SQL, proj4, buffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 100 || !['GPKG', 'GP10', 'GP11'].includes(String.fromCharCode(...bytes.subarray(68, 72)))) {
      throw new Error('Not a valid GeoPackage (.gpkg) file.');
    }
    const db = new SQL.Database(bytes);
    try {
      db.run('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;');
      const tables = new Set(db.exec('PRAGMA main.table_list')[0].values
        .filter(([schema, , type]) => schema === 'main' && type === 'table').map(([, name]) => name));
      if (!['gpkg_contents', 'gpkg_spatial_ref_sys'].every(name => tables.has(name))) {
        throw new Error('GeoPackage metadata tables are missing.');
      }
      if (!db.exec("SELECT 1 FROM gpkg_contents WHERE data_type = 'features' LIMIT 1").length) {
        throw new Error('This GeoPackage contains no vector feature layers. Raster tiles and attribute-only tables are not imported.');
      }
      if (!tables.has('gpkg_geometry_columns')) throw new Error('GeoPackage geometry metadata is missing.');
      const layers = db.exec(`SELECT c.table_name, c.identifier, g.column_name, g.srs_id
        FROM gpkg_contents c JOIN gpkg_geometry_columns g ON c.table_name = g.table_name
        WHERE c.data_type = 'features' ORDER BY c.table_name`)[0]?.values || [];
      if (!layers.length) throw new Error('GeoPackage geometry metadata does not match any feature tables.');
      const hasWkt2 = db.exec('PRAGMA table_info(gpkg_spatial_ref_sys)')[0].values.some(([, name]) => name === 'definition_12_063');
      for (const [index, [table, identifier, geometryColumn, srs]] of layers.entries()) {
        const name = identifier || table;
        let statement;
        try {
          if (!tables.has(table)) throw new Error('The feature table is missing or is not a regular SQLite table.');
          const project = projection(db, srs, proj4, hasWkt2);
          statement = db.prepare(`SELECT * FROM main.${quote(table)}`);
          const columns = statement.getColumnNames();
          const geometryIndex = columns.indexOf(geometryColumn);
          if (geometryIndex < 0) throw new Error('The geometry column is missing.');
          const features = [];
          while (statement.step()) {
            const row = statement.get(null, { useBigInt: true });
            const blob = row[geometryIndex];
            const geometry = blob === null ? null : readGeometry(blob, srs, project);
            const properties = Object.fromEntries(columns.flatMap((column, i) => i === geometryIndex ? [] : [[column, attribute(row[i])]]));
            features.push({ type: 'Feature', geometry, properties });
          }
          yield { name, index, total: layers.length, collection: { type: 'FeatureCollection', features } };
        } catch (error) {
          yield { name, error: error.message || String(error) };
        } finally {
          statement?.free();
        }
      }
    } finally {
      db.close();
    }
  }

  globalThis.GeoPackageReader = { read };
})();
