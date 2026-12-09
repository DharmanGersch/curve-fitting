import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { defaultParams } from '../src/fitting.js';

const bootstrap = `
  import { parentPort, workerData } from 'node:worker_threads';
  globalThis.self = { postMessage: (value) => parentPort.postMessage(value) };
  await import(workerData.url);
  parentPort.on('message', (data) => {
    parentPort.postMessage({ type: 'started' });
    self.onmessage({ data });
  });
  parentPort.postMessage({ type: 'ready' });
`;

function startWorker() {
  return new Worker(new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`), {
    workerData: { url: new URL('../src/compute-worker.js', import.meta.url).href },
  });
}

function waitFor(worker, type) {
  return new Promise((resolve, reject) => {
    const onMessage = (message) => {
      if (message.type === 'error') { cleanup(); reject(new Error(message.message)); }
      else if (message.type === type) { cleanup(); resolve(message); }
    };
    const onError = (error) => { cleanup(); reject(error); };
    const cleanup = () => { worker.off('message', onMessage); worker.off('error', onError); };
    worker.on('message', onMessage); worker.on('error', onError);
  });
}

test('worker fits only the requested objects and reports progress', async () => {
  const worker = startWorker();
  try {
    await waitFor(worker, 'ready');
    const polylines = [
      { pts: [[0, 0], [1, 0], [2, 0]], closed: false },
      { pts: [[0, 0], [1, 0], [1, 1], [0, 0]], closed: true },
    ];
    const progress = [];
    worker.on('message', (message) => { if (message.type === 'progress') progress.push(message.value); });
    const result = waitFor(worker, 'result');
    worker.postMessage({ kind: 'fit', algorithm: 'greedy', polylines,
      params: polylines.map(() => ({ ...defaultParams(1), allowArcs: false })) });
    const { value } = await result;
    assert.equal(value.per.length, 2);
    assert.equal(value.per[0].segs.length, 1);
    assert.equal(value.per[1].segs.length, 3);
    assert.deepEqual(progress, [0.5, 1]);
  } finally { await worker.terminate(); }
});

test('terminating an active worker stops a long computation', async () => {
  const worker = startWorker();
  try {
    await waitFor(worker, 'ready');
    const started = waitFor(worker, 'started');
    const pts = Array.from({ length: 20000 }, (_, i) => [i / 10, 0]);
    worker.postMessage({ kind: 'fit', algorithm: 'dp', polylines: [{ pts, closed: false }],
      params: [{ ...defaultParams(1), allowArcs: false }] });
    await started;
    assert.equal(await worker.terminate(), 1);
  } finally { await worker.terminate(); }
});

test('worker tuning returns settings and progress without fitting on the UI thread', async () => {
  const worker = startWorker();
  try {
    await waitFor(worker, 'ready');
    const progress = [];
    worker.on('message', (message) => { if (message.type === 'progress') progress.push(message.value); });
    const result = waitFor(worker, 'result');
    worker.postMessage({ kind: 'tune', algorithm: 'greedy',
      polylines: [{ pts: [[0, 0], [1, 0], [2, 0]], closed: false }],
      params: { ...defaultParams(1), allowArcs: false }, unit: 1 });
    const { value } = await result;
    assert.ok(value.params.tol > 0);
    assert.equal(value.stats.segs, 1);
    assert.equal(progress.at(-1), 1);
  } finally { await worker.terminate(); }
});
