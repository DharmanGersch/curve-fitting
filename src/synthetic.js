// Synthetic noisy plan section: a turtle-built wall outline plus a column and curved partition.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const D2R = Math.PI / 180;

// pieces: ['L', length] or ['A', radius, sweepDeg(+ccw)]
function turtle(x, y, headingDeg, pieces) {
  let h = headingDeg * D2R;
  const out = [];
  for (const [t, a, b] of pieces) {
    if (t === 'L') {
      out.push({ type: 'line', x0: x, y0: y, x1: x + a * Math.cos(h), y1: y + a * Math.sin(h) });
      x += a * Math.cos(h); y += a * Math.sin(h);
    } else {
      const sw = b * D2R, s = Math.sign(sw);
      const cx = x + a * s * -Math.sin(h), cy = y + a * s * Math.cos(h);
      const a0 = Math.atan2(y - cy, x - cx);
      out.push({ type: 'arc', cx, cy, r: a, a0, sweep: sw });
      x = cx + a * Math.cos(a0 + sw); y = cy + a * Math.sin(a0 + sw);
      h += sw;
    }
  }
  return out;
}

function sample(prims, spacing, jitter, sigma, outlierRate, rnd) {
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const pts = [];
  for (const p of prims) {
    const len = p.type === 'line' ? Math.hypot(p.x1 - p.x0, p.y1 - p.y0) : Math.abs(p.sweep) * p.r;
    let s = pts.length ? spacing * (0.5 + rnd() * jitter) : 0;
    while (s < len) {
      let x, y, nx, ny;
      if (p.type === 'line') {
        const t = s / len;
        x = p.x0 + (p.x1 - p.x0) * t; y = p.y0 + (p.y1 - p.y0) * t;
        nx = -(p.y1 - p.y0) / len; ny = (p.x1 - p.x0) / len;
      } else {
        const a = p.a0 + (p.sweep * s) / len;
        nx = Math.cos(a); ny = Math.sin(a);
        x = p.cx + p.r * nx; y = p.cy + p.r * ny;
      }
      let off = gauss() * sigma;
      if (rnd() < outlierRate) off += (rnd() < 0.5 ? -1 : 1) * (0.08 + rnd() * 0.25);
      pts.push([x + nx * off, y + ny * off]);
      s += spacing * (1 + (rnd() - 0.5) * jitter);
    }
  }
  return pts;
}

export function generateSynthetic({ seed = 7, sigma = 0.008, outlierRate = 0.003, spacing = 0.05 } = {}) {
  const rnd = mulberry32(seed);
  const wall = turtle(0, 0, 0, [
    ['L', 20], ['A', 2, 90], ['L', 11], ['A', 2, 90], ['L', 6],
    ['A', 1.2, -90], ['L', 2.5], ['A', 1.2, 90], ['L', 1.5], ['A', 1.2, 90], ['L', 2.5], ['A', 1.2, -90],
    ['L', 3], ['A', 2, 90], ['L', 8], ['A', 7, 130], ['L', 4],
  ]);
  const column = turtle(10 + 1, 7, 90, [['A', 1, 360]]);
  const partition = turtle(4, 4, 15, [['A', 9, 35], ['L', 3], ['A', 6, -45]]);
  const sets = [['outer wall', wall], ['column', column], ['curved partition', partition]];
  return sets.map(([name, truth]) => ({
    name,
    closed: name === 'column',
    truth,
    pts: sample(truth, spacing, 0.4, sigma, outlierRate, rnd),
  }));
}
