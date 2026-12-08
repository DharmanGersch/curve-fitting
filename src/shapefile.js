import { makeZip } from './zip.js';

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

function header(view, bytes, box) {
  view.setInt32(0, 9994); view.setInt32(24, bytes / 2);
  view.setInt32(28, 1000, true); view.setInt32(32, 3, true);
  box.forEach((v, i) => view.setFloat64(36 + i * 8, v, true));
}

export function buildShapefile(records) {
  if (!records.length || records.some((r) => !r.parts.length || r.parts.some((p) => p.length < 2))) {
    throw new Error('Each exported polyline must have at least two points.');
  }
  const box = bounds(records);
  const sizes = records.map((r) => 44 + r.parts.length * 4 + r.parts.reduce((n, p) => n + p.length * 16, 0));
  const shp = new Uint8Array(100 + sizes.reduce((n, s) => n + 8 + s, 0));
  const shx = new Uint8Array(100 + records.length * 8);
  const sv = new DataView(shp.buffer), iv = new DataView(shx.buffer);
  header(sv, shp.length, box); header(iv, shx.length, box);
  let offset = 100;
  records.forEach((rec, index) => {
    const size = sizes[index], partCount = rec.parts.length;
    sv.setInt32(offset, index + 1); sv.setInt32(offset + 4, size / 2);
    iv.setInt32(100 + index * 8, offset / 2); iv.setInt32(104 + index * 8, size / 2);
    const base = offset + 8;
    sv.setInt32(base, 3, true);
    bounds([rec]).forEach((v, i) => sv.setFloat64(base + 4 + i * 8, v, true));
    sv.setInt32(base + 36, partCount, true);
    const count = rec.parts.reduce((n, p) => n + p.length, 0);
    sv.setInt32(base + 40, count, true);
    let point = 0;
    rec.parts.forEach((part, i) => {
      sv.setInt32(base + 44 + i * 4, point, true);
      for (const [x, y] of part) {
        const at = base + 44 + partCount * 4 + point++ * 16;
        sv.setFloat64(at, x, true); sv.setFloat64(at + 8, y, true);
      }
    });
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
  const polylines = [];
  for (let p = 100; p < end;) {
    if (p + 8 > end) throw new Error('Truncated shapefile record.');
    const bytes = v.getInt32(p + 4) * 2, base = p + 8, next = base + bytes;
    if (bytes < 4 || next > end) throw new Error('Invalid shapefile record length.');
    const type = v.getInt32(base, true);
    if (type !== 0) {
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
        polylines.push({ name: `Record ${v.getInt32(p)} part ${i + 1}`, pts, closed: type === 5 || type === 15 || type === 25 });
      }
    }
    p = next;
  }
  if (!polylines.length) throw new Error('Shapefile contains no polylines.');
  return { polylines };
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

export function zipShapefile(records, fields = FIT_FIELDS, prj = null, name = 'fit') {
  const { shp, shx } = buildShapefile(records);
  const files = [{ name: `${name}.shp`, data: shp }, { name: `${name}.shx`, data: shx },
    { name: `${name}.dbf`, data: buildDbf(records, fields) }];
  if (prj) files.push({ name: `${name}.prj`, data: new TextEncoder().encode(prj) });
  return makeZip(files);
}
