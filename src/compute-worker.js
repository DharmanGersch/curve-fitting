import { fitPolyline, summarize } from './fitting.js';
import { autotune } from './tune.js';

self.onmessage = async ({ data }) => {
  try {
    if (data.kind === 'fit') {
      const per = [];
      for (let i = 0; i < data.polylines.length; i++) {
        const line = data.polylines[i];
        per.push(fitPolyline(data.algorithm, line.pts, data.params[i], line.closed));
        self.postMessage({ type: 'progress', value: (i + 1) / data.polylines.length });
      }
      self.postMessage({ type: 'result', value: { per, stats: summarize(per, data.polylines) } });
    } else if (data.kind === 'tune') {
      const value = await autotune(data.algorithm, data.polylines, data.params, {
        unit: data.unit, iterations: 40,
        onProgress: (progress) => self.postMessage({ type: 'progress', value: progress }),
      });
      self.postMessage({ type: 'result', value });
    } else throw new Error('Unknown compute request.');
  } catch (error) {
    self.postMessage({ type: 'error', message: error.message || String(error) });
  }
};
