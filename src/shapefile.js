import { makeZip } from './zip.js';
import { assertJoinedSegments, segmentPoints } from './fitting.js';

export const FIT_FIELDS = [
  { name: 'PLINE', type: 'N', length: 10, decimals: 0 },
  { name: 'TYPE', type: 'C', length: 8 },
  { name: 'RADIUS', type: 'N', length: 18, decimals: 6 },
  { name: 'SWEEP_DEG', type: 'N', length: 18, decimals: 6 },
  { name: 'MAX_ERR', type: 'N', length: 18, decimals: 6 },
];

function bounds(records) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const rec of records) for (const part of rec.parts) for (const [x, y] of part) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Coordinates must be finite.');
    b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y);
    b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y);
  }
  if (!Number.isFinite(b[0])) throw new Error('No coordinates to export.');
  return b;
}

function header(view, bytes, box, shapeType = 3) {
  view.setInt32(0, 9994); view.setInt32(24, bytes / 2);
  view.setInt32(28, 1000, true); view.setInt32(32, shapeType, true);
  box.forEach((v, i) => view.setFloat64(36 + i * 8, v, true));
}

function shapeContent(parts, shapeType) {
  if (![3, 5].includes(shapeType)) {
    throw new Error(`Cannot rebuild selected parts of shape type ${shapeType} without losing Z/M coordinates.`);
  }
  if (!parts.length || parts.some((p) => p.length < 2)) {
    throw new Error('Each exported polyline must have at least two points.');
  }
  const box = bounds([{ parts }]);
  const count = parts.reduce((n, p) => n + p.length, 0);
  const content = new Uint8Array(44 + parts.length * 4 + count * 16);
  const v = new DataView(content.buffer);
  v.setInt32(0, shapeType, true);
  box.forEach((n, i) => v.setFloat64(4 + i * 8, n, true));
  v.setInt32(36, parts.length, true); v.setInt32(40, count, true);
  let point = 0;
  parts.forEach((part, i) => {
    v.setInt32(44 + i * 4, point, true);
    for (const [x, y] of part) {
      const at = 44 + parts.length * 4 + point++ * 16;
      v.setFloat64(at, x, true); v.setFloat64(at + 8, y, true);
    }
  });
  return content;
}

export function buildShapefile(records, shapeType = 3) {
  if (!records.length || records.some((r) =>
    (!r.content && (!r.parts?.length || r.parts.some((p) => p.length < 2))) ||
    (r.content && (r.content.length < 4 || ![0, shapeType].includes(new DataView(r.content.buffer, r.content.byteOffset, r.content.byteLength).getInt32(0, true))))
  )) {
    throw new Error('Each exported shape record must have valid geometry.');
  }
  const contents = records.map((r) => r.content || shapeContent(r.parts, shapeType));
  const geometry = records.filter((r) => r.parts?.length);
  const box = bounds(geometry);
  const sizes = contents.map((content) => content.length);
  const shp = new Uint8Array(100 + sizes.reduce((n, s) => n + 8 + s, 0));
  const shx = new Uint8Array(100 + records.length * 8);
  const sv = new DataView(shp.buffer), iv = new DataView(shx.buffer);
  header(sv, shp.length, box, shapeType); header(iv, shx.length, box, shapeType);
  let offset = 100;
  records.forEach((rec, index) => {
    const size = sizes[index];
    sv.setInt32(offset, index + 1); sv.setInt32(offset + 4, size / 2);
    iv.setInt32(100 + index * 8, offset / 2); iv.setInt32(104 + index * 8, size / 2);
    shp.set(contents[index], offset + 8);
    offset += 8 + size;
  });
  return { shp, shx };
}

export function parseShp(buffer) {
  const v = new DataView(buffer);
  if (v.byteLength < 100 || v.getInt32(0) !== 9994 || v.getInt32(28, true) !== 1000) throw new Error('Invalid shapefile header.');
  const end = v.getInt32(24) * 2, shape = v.getInt32(32, true);
  if (end < 100 || end > v.byteLength) throw new Error('Truncated shapefile.');
  if (![3, 5, 13, 15, 23, 25].includes(shape)) throw new Error('Only polyline and polygon shapefiles are supported.');
  const polylines = [], records = [];
  for (let p = 100; p < end;) {
    if (p + 8 > end) throw new Error('Truncated shapefile record.');
    const bytes = v.getInt32(p + 4) * 2, base = p + 8, next = base + bytes;
    if (bytes < 4 || next > end) throw new Error('Invalid shapefile record length.');
    const type = v.getInt32(base, true);
    if (type === 0) {
      records.push({ type, parts: [], content: new Uint8Array(v.buffer, v.byteOffset + base, bytes).slice() });
    } else {
      if (type !== shape || bytes < 44) throw new Error('Invalid or mixed shapefile geometry.');
      const parts = v.getInt32(base + 36, true), count = v.getInt32(base + 40, true);
      if (parts < 1 || count < 2 || 44 + parts * 4 + count * 16 > bytes) throw new Error('Invalid shapefile geometry.');
      const starts = Array.from({ length: parts }, (_, i) => v.getInt32(base + 44 + i * 4, true));
      if (starts[0] !== 0 || starts.some((s, i) => s < 0 || s >= count || (i > 0 && s <= starts[i - 1]))) throw new Error('Invalid shapefile parts.');
      for (let i = 0; i < parts; i++) {
        const pts = [];
        for (let j = starts[i]; j < (starts[i + 1] ?? count); j++) {
          const at = base + 44 + parts * 4 + j * 16;
          const x = v.getFloat64(at, true), y = v.getFloat64(at + 8, true);
          if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Invalid shapefile coordinate.');
          pts.push([x, y]);
        }
        if (pts.length < 2) throw new Error('Shapefile part has fewer than two points.');
        const first = pts[0], last = pts[pts.length - 1];
        polylines.push({ name: `Record ${records.length + 1} part ${i + 1}`, pts,
          closed: type === 5 || type === 15 || type === 25 || (first[0] === last[0] && first[1] === last[1]),
          sourceRecordIndex: records.length, sourcePartIndex: i });
      }
      records.push({ type, parts: polylines.slice(-parts).map((part) => part.pts),
        content: new Uint8Array(v.buffer, v.byteOffset + base, bytes).slice() });
    }
    p = next;
  }
  if (!polylines.length) throw new Error('Shapefile contains no polylines.');
  return { polylines, records, shapeType: shape };
}

function buildDbf(records, fields) {
  const enc = new TextEncoder(), headerSize = 33 + fields.length * 32;
  const recordSize = 1 + fields.reduce((n, f) => n + f.length, 0);
  const out = new Uint8Array(headerSize + recordSize * records.length + 1);
  const v = new DataView(out.buffer), now = new Date();
  out[0] = 3; out[1] = now.getFullYear() - 1900; out[2] = now.getMonth() + 1; out[3] = now.getDate();
  v.setUint32(4, records.length, true); v.setUint16(8, headerSize, true); v.setUint16(10, recordSize, true);
  fields.forEach((f, i) => {
    const at = 32 + 32 * i;
    out.set(enc.encode(f.name.slice(0, 10)), at); out[at + 11] = f.type.charCodeAt(0);
    out[at + 16] = f.length; out[at + 17] = f.decimals || 0;
  });
  out[headerSize - 1] = 13;
  records.forEach((r, i) => {
    let at = headerSize + i * recordSize;
    out[at++] = 32;
    for (const f of fields) {
      const value = r.attrs?.[f.name];
      let text = value == null ? '' : f.type === 'N' ? Number(value).toFixed(f.decimals || 0) : String(value);
      if (text.length > f.length) throw new Error(`Value too long for DBF field ${f.name}.`);
      text = f.type === 'N' ? text.padStart(f.length) : text.padEnd(f.length);
      const bytes = enc.encode(text);
      if (bytes.length > f.length) throw new Error(`Non-ASCII value too long for DBF field ${f.name}.`);
      out.fill(32, at, at + f.length); out.set(bytes, at); at += f.length;
    }
  });
  out[out.length - 1] = 26;
  return out;
}

export function parseDbf(buffer) {
  const v = new DataView(buffer);
  if (v.byteLength < 33) throw new Error('Invalid DBF header.');
  const count = v.getUint32(4, true), headerSize = v.getUint16(8, true), recordSize = v.getUint16(10, true);
  if (headerSize < 33 || headerSize > v.byteLength || recordSize < 1 || headerSize + count * recordSize > v.byteLength) {
    throw new Error('Truncated or invalid DBF table.');
  }
  const fields = [];
  for (let at = 32; at < headerSize && v.getUint8(at) !== 13; at += 32) {
    if (at + 32 > headerSize) throw new Error('Invalid DBF field descriptor.');
    const descriptor = new Uint8Array(v.buffer, v.byteOffset + at, 32).slice();
    const nameBytes = descriptor.subarray(0, 11), stop = nameBytes.indexOf(0);
    const name = String.fromCharCode(...nameBytes.subarray(0, stop < 0 ? 11 : stop)).trim();
    const length = descriptor[16], decimals = descriptor[17], type = String.fromCharCode(descriptor[11]);
    if (!name || !length) throw new Error('Invalid DBF field descriptor.');
    fields.push({ name, type, length, decimals, descriptor });
  }
  const descriptorEnd = 32 + fields.length * 32;
  if (descriptorEnd >= headerSize || v.getUint8(descriptorEnd) !== 13) {
    throw new Error('Invalid DBF field descriptor terminator.');
  }
  if (1 + fields.reduce((n, f) => n + f.length, 0) !== recordSize) {
    throw new Error('DBF field lengths do not match the record size.');
  }
  const records = Array.from({ length: count }, (_, i) =>
    new Uint8Array(v.buffer, v.byteOffset + headerSize + i * recordSize, recordSize).slice());
  const trailerAt = headerSize + count * recordSize;
  return {
    header: new Uint8Array(v.buffer, v.byteOffset, headerSize).slice(), headerSize, recordSize,
    fields, records, trailer: new Uint8Array(v.buffer, v.byteOffset + trailerAt, v.byteLength - trailerAt).slice(),
  };
}

export function dbfProperties(dbf, recordIndex, companions = []) {
  const record = dbf.records[recordIndex];
  if (!record) throw new Error(`Missing DBF row for source record ${recordIndex}.`);
  const cpg = companions.find((file) => file.suffix.toLowerCase() === '.cpg');
  let encoding = cpg ? new TextDecoder('ascii').decode(cpg.data).trim() : 'windows-1252';
  if (/^\d+$/.test(encoding)) encoding = encoding === '65001' ? 'utf-8' : `windows-${encoding}`;
  let decoder;
  try { decoder = new TextDecoder(encoding, { fatal: true }); }
  catch { throw new Error(`Unsupported DBF text encoding "${encoding}" in the .cpg file.`); }
  let offset = 1;
  const properties = dbf.fields.map((field) => {
    const raw = record.subarray(offset, offset + field.length);
    offset += field.length;
    if (!['C', 'N', 'F', 'D', 'L', 'M'].includes(field.type)) {
      return [field.name, `(unsupported DBF field type ${field.type})`];
    }
    if (field.type === 'M') return [field.name, `${decoder.decode(raw).trim()} (memo reference)`];
    return [field.name, decoder.decode(raw).trim()];
  });
  return { properties, encoding, assumedEncoding: !cpg };
}

function dbfValue(field, value) {
  if (value == null) return ' '.repeat(field.length);
  let text = field.type === 'N' ? Number(value).toFixed(field.decimals || 0) : String(value);
  if (text.length > field.length) throw new Error(`Value too long for DBF field ${field.name}.`);
  text = field.type === 'N' ? text.padStart(field.length) : text.padEnd(field.length);
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > field.length) throw new Error(`Non-ASCII value too long for DBF field ${field.name}.`);
  return text;
}

function dbfDescriptor(field) {
  const bytes = new Uint8Array(32), name = new TextEncoder().encode(field.name);
  if (name.length > 10 || !field.length || field.length > 254) throw new Error(`Invalid DBF field definition: ${field.name}.`);
  bytes.set(name, 0); bytes[11] = field.type.charCodeAt(0); bytes[16] = field.length; bytes[17] = field.decimals || 0;
  return bytes;
}

function buildDbfFromSource(source, records, addFields = []) {
  const existing = new Set(source.fields.map((f) => f.name.trim().toUpperCase()));
  const fields = addFields.filter((f) => !existing.has(f.name.toUpperCase()));
  const descriptors = fields.map((f) => ({ ...f, descriptor: dbfDescriptor(f) }));
  const extraBytes = descriptors.reduce((n, f) => n + f.length, 0);
  const headerSize = source.headerSize + descriptors.length * 32;
  const recordSize = source.recordSize + extraBytes;
  const out = new Uint8Array(headerSize + recordSize * records.length + source.trailer.length);
  const v = new DataView(out.buffer);
  out.set(source.header.subarray(0, 32), 0);
  let headerAt = 32;
  for (const field of source.fields) { out.set(field.descriptor, headerAt); headerAt += 32; }
  for (const field of descriptors) { out.set(field.descriptor, headerAt); headerAt += 32; }
  out.set(source.header.subarray(32 + source.fields.length * 32), headerAt);
  v.setUint32(4, records.length, true); v.setUint16(8, headerSize, true); v.setUint16(10, recordSize, true);
  records.forEach((record, i) => {
    const sourceRow = source.records[record.sourceRecordIndex];
    if (!sourceRow) throw new Error(`Missing DBF row for source record ${record.sourceRecordIndex}.`);
    const at = headerSize + i * recordSize;
    out.set(sourceRow, at);
    let fieldAt = at + source.recordSize;
    for (const field of descriptors) {
      const text = dbfValue(field, record.attrs?.[field.name]);
      out.set(new TextEncoder().encode(text), fieldAt); fieldAt += field.length;
    }
  });
  out.set(source.trailer, headerSize + recordSize * records.length);
  return out;
}

const COMPANION_SUFFIXES = ['.shp.aux.xml', '.shp.xml', '.prj', '.qpj', '.cpg', '.dbt', '.fpt', '.qml', '.sld', '.xml'];
const INDEX_SUFFIXES = ['.sbn', '.sbx', '.fbn', '.fbx', '.qix', '.fix', '.ain', '.aih', '.atx', '.idm', '.ind', '.ixs', '.mxs'];

function appendCompanions(files, companions, name, warnings) {
  const suffixes = [...COMPANION_SUFFIXES, ...INDEX_SUFFIXES].sort((a, b) => b.length - a.length);
  for (const file of companions) {
    const lower = file.suffix.toLowerCase(), suffix = suffixes.find((candidate) => lower === candidate);
    if (suffix && INDEX_SUFFIXES.includes(suffix)) {
      warnings.push(`Rebuilt spatial index instead of copying stale ${file.suffix}.`);
    } else if (suffix) {
      files.push({ name: `${name}${file.suffix}`, data: file.data });
      if (suffix === '.shp.xml' || suffix === '.shp.aux.xml') {
        warnings.push(`Copied ${file.suffix} unchanged; its extents or feature metadata may describe the original geometry.`);
      }
    }
    else warnings.push(`Skipped unsupported shapefile companion ${file.suffix}; its format is not understood.`);
  }
}

export function zipShapefile(records, fields = FIT_FIELDS, prj = null, name = 'fit', options = {}) {
  const shapeType = options.shapeType || 3;
  const { shp, shx } = buildShapefile(records, shapeType);
  const dbf = options.sourceDbf
    ? buildDbfFromSource(options.sourceDbf, records, fields)
    : buildDbf(records, fields);
  const files = [{ name: `${name}.shp`, data: shp }, { name: `${name}.shx`, data: shx }, { name: `${name}.dbf`, data: dbf }];
  const warnings = [];
  appendCompanions(files, options.companions || [], name, warnings);
  if ([13, 15, 23, 25].includes(options.sourceShapeType)) {
    warnings.push('Fitted output is XY-only; original Z/M ordinates are not retained.');
  }
  const hasProjection = files.some((f) => f.name.toLowerCase() === `${name}.prj`.toLowerCase());
  if (prj && !hasProjection) {
    const data = typeof prj === 'string' ? new TextEncoder().encode(prj) : prj;
    files.push({ name: `${name}.prj`, data });
  }
  return options.returnWarnings ? { archive: makeZip(files), warnings } : makeZip(files);
}

export function fittedShapeRecords(data, fitIndices, fitResult, sourceShape = null) {
  if (fitIndices.length !== fitResult.per.length) throw new Error('Fitted results do not match the selected objects.');
  const grouped = new Map(), selected = new Set();
  fitIndices.forEach((dataIndex, fitIndex) => {
    if (selected.has(dataIndex)) throw new Error('An input object was selected more than once.');
    selected.add(dataIndex);
    const source = data[dataIndex], segments = fitResult.per[fitIndex].segs;
    if (!source) throw new Error('A selected input object is missing.');
    assertJoinedSegments(segments, source.closed);
    const sourceIndex = sourceShape ? source.sourceRecordIndex : dataIndex;
    const partIndex = sourceShape ? source.sourcePartIndex : 0;
    if (!Number.isInteger(sourceIndex) || !Number.isInteger(partIndex) ||
        (sourceShape && !sourceShape.records[sourceIndex]?.parts[partIndex])) {
      throw new Error('Fitted output cannot be mapped to its source shapefile record.');
    }
    if (!grouped.has(sourceIndex)) grouped.set(sourceIndex, []);
    const points = [];
    let maxErr = 0;
    for (const segment of segments) {
      const tolerance = segment.tol;
      if (!(tolerance > 0) || !Number.isFinite(tolerance)) throw new Error('A fitted segment has no valid deviation tolerance.');
      const vertices = segmentPoints(segment, segment.type === 'arc'
        ? Math.min(tolerance / 4, tolerance - segment.err) : tolerance / 4);
      const approximation = segment.type === 'arc'
        ? 2 * segment.r * Math.sin(segment.sweep / (4 * (vertices.length - 1))) ** 2 : 0;
      maxErr = Math.max(maxErr, segment.err + approximation);
      for (let k = points.length ? 1 : 0; k < vertices.length; k++) points.push(vertices[k]);
    }
    if (source.closed && (points.length < 4 ||
        points[0][0] !== points[points.length - 1][0] || points[0][1] !== points[points.length - 1][1])) {
      throw new Error('Cannot export a closed object as an invalid or open ring.');
    }
    grouped.get(sourceIndex).push({ partIndex, points, segments, maxErr });
  });
  return [...grouped].sort(([a], [b]) => a - b).map(([sourceIndex, parts]) => {
    parts.sort((a, b) => a.partIndex - b.partIndex);
    if (sourceShape && [5, 15, 25].includes(sourceShape.shapeType) &&
        parts.length !== sourceShape.records[sourceIndex].parts.length) {
      throw new Error('Select all parts of a polygon record to preserve its shell/hole topology.');
    }
    const single = parts.length === 1 && parts[0].segments.length === 1 ? parts[0].segments[0] : null;
    return {
      sourceRecordIndex: sourceIndex,
      parts: parts.map((part) => part.points),
      attrs: { PLINE: sourceIndex + 1, TYPE: single ? (single.connector ? 'join' : single.type) : 'mixed',
        RADIUS: single?.r, SWEEP_DEG: single?.sweep == null ? null : single.sweep * 180 / Math.PI,
        MAX_ERR: parts.reduce((max, part) => Math.max(max, part.maxErr), 0) },
    };
  });
}

export function zipInputSubset(sourceShape, sourceDbf, polylines, selectedIndices, companions = [], name = 'input') {
  const selected = new Map();
  for (const index of selectedIndices) {
    const line = polylines[index];
    if (!line || !Number.isInteger(line.sourceRecordIndex) || !Number.isInteger(line.sourcePartIndex)) {
      throw new Error('Input subset cannot be mapped to original shapefile records.');
    }
    if (!selected.has(line.sourceRecordIndex)) selected.set(line.sourceRecordIndex, new Set());
    selected.get(line.sourceRecordIndex).add(line.sourcePartIndex);
  }
  if (sourceDbf && sourceDbf.records.length !== sourceShape.records.length) {
    throw new Error('DBF record count does not match the source SHP; preserving attributes is unsafe.');
  }
  const allVisibleSelected = selectedIndices.length === polylines.length;
  const records = [], dbfRows = [];
  let omittedNullShapes = 0;
  sourceShape.records.forEach((record, sourceRecordIndex) => {
    const partIndexes = selected.get(sourceRecordIndex);
    if (!partIndexes?.size) {
      if (record.type === 0 && allVisibleSelected) {
        records.push({ type: 0, content: record.content, parts: [] });
        dbfRows.push({ sourceRecordIndex });
      } else if (record.type === 0) omittedNullShapes++;
      return;
    }
    const parts = [...partIndexes].sort((a, b) => a - b).map((i) => record.parts[i]);
    if (parts.length === record.parts.length) {
      records.push({ content: record.content, parts: record.parts });
    } else if ([5, 15, 25].includes(sourceShape.shapeType)) {
      throw new Error('Partial selection of polygon parts is unsupported because it can break shell/hole topology. Select all parts of that polygon record or none.');
    } else if (sourceShape.shapeType === 3) {
      records.push({ content: shapeContent(parts, 3), parts });
    } else {
      throw new Error(`Partial selection of shape type ${sourceShape.shapeType} is unsupported because rebuilding would discard Z/M coordinates.`);
    }
    dbfRows.push({ sourceRecordIndex });
  });
  const { shp, shx } = buildShapefile(records, sourceShape.shapeType);
  const files = [{ name: `${name}.shp`, data: shp }, { name: `${name}.shx`, data: shx }];
  if (sourceDbf) files.push({ name: `${name}.dbf`, data: buildDbfFromSource(sourceDbf, dbfRows) });
  const warnings = [];
  appendCompanions(files, companions, name, warnings);
  if (omittedNullShapes) warnings.push(`Omitted ${omittedNullShapes} null-shape record(s) because they have no selectable geometry.`);
  return { archive: makeZip(files), warnings };
}
