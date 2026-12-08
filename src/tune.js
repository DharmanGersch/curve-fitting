// Auto-tuning: random search followed by shrinking-step coordinate refinement.
// Objective: minimise segment count (+ fidelity-weighted RMS) while keeping every
// point within the user's deviation budget.
import { PARAM_DEFS, fitDataset } from './fitting.js';
import { mulberry32 } from './synthetic.js';

const tick = () => new Promise((r) => setTimeout(r, 0));

export function score(stats, budget, fidelity) {
  const over = stats.maxErr > budget * 1.0001 ? 1e6 : 0;
  return stats.segs + fidelity * (stats.rms / budget) + over;
}

function ranges(algo, budget, unit) {
  return PARAM_DEFS.filter((d) => d.tunable && d.algos.includes(algo)).map((d) => ({ ...d }))
    .concat([{ key: 'tol', min: budget * 0.3, max: budget, log: false, special: true }])
    .map((d) => (d.scale && !d.special ? { ...d, min: d.min * unit, max: d.max * unit } : d));
}

export async function autotune(algo, polylines, base, { budget, iterations = 120, unit = 1, fidelity = 10, seed = 1, onProgress, shouldStop } = {}) {
  const rnd = mulberry32(seed);
  budget = budget ?? base.tol;
  const defs = ranges(algo, budget, unit);
  const evalP = (p) => { const r = fitDataset(algo, polylines, p); return { ...r, score: score(r.stats, budget, fidelity) }; };
  const draw = (d, cur, spread) => {
    if (d.type === 'bool') return rnd() < 0.5;
    let t = rnd();
    let v;
    if (spread == null) v = d.log ? Math.exp(Math.log(d.min) + t * (Math.log(d.max) - Math.log(d.min))) : d.min + t * (d.max - d.min);
    else {
      const span = d.log ? Math.log(d.max) - Math.log(d.min) : d.max - d.min;
      const c = d.log ? Math.log(cur) : cur;
      v = c + (rnd() - 0.5) * 2 * spread * span;
      v = d.log ? Math.exp(v) : v;
    }
    v = Math.min(d.max, Math.max(d.min, v));
    return d.int ? Math.round(v) : v;
  };
  const start = { ...base, tol: budget };
  let best = { params: start, ...evalP(start) };
  const initial = best.score;
  const history = [best.score];
  const total = iterations;
  let completed = 0;
  for (let it = 0; it < total; it++) {
    if (shouldStop?.()) break;
    const explore = it < total * 0.4;
    const cand = { ...best.params };
    if (explore) for (const d of defs) cand[d.key] = draw(d);
    else {
      const spread = 0.35 * (1 - (it - total * 0.4) / (total * 0.6)) + 0.03;
      const nChange = 1 + Math.floor(rnd() * 2);
      for (let c = 0; c < nChange; c++) { const d = defs[Math.floor(rnd() * defs.length)]; cand[d.key] = draw(d, best.params[d.key], spread); }
    }
    const r = evalP(cand);
    if (r.score < best.score) best = { params: cand, ...r };
    history.push(best.score);
    completed = it + 1;
    if (it % 4 === 0) { onProgress?.((it + 1) / total, best, initial); await tick(); }
  }
  onProgress?.(total ? completed / total : 1, best, initial);
  return { params: best.params, score: best.score, stats: best.stats, initial, history };
}
