import { ALGORITHMS, PARAM_DEFS, defaultParams, fitDataset, fitPolyline, segmentPoints } from './fitting.js';
import { generateSynthetic } from './synthetic.js';
import { autotune } from './tune.js';
import { FIT_FIELDS, parseDbf, parseShp, zipInputSubset, zipShapefile } from './shapefile.js';
import { readZip } from './zip.js';
import { exportFitted3dm, exportInput3dm, loadRhino3dm, read3dm } from './rhino3dm.js';
import { fitView, toWorld, zoomView, panView, segmentLength, pickSegment, objectsInWindow, pickPolyline } from './view.js';

const $ = (id) => document.getElementById(id);
const canvas = $('view'), ctx = canvas.getContext('2d');
let data = [], results = {}, algorithm = 'greedy', params = defaultParams(), paramsByAlgo = {}, paramsByObject = new Map(), parameterObjectIndex = null, unit = 1, prj = null;
let sourceShape = null, sourceDbf = null, sourceCompanions = [], source3dm = null, sourceWarnings = [];
let animation = null, timer = null, tuning = false, stopTune = false, revision = 0;
let viewport = null, baseScale = 1, selected = null, drag = null;
let included = new Set(), selectedObjects = new Set(), fitIndices = [], canvasMode = 'select';
const synth = { seed: 7, sigma: 0.008, outlierRate: 0.003, spacing: 0.05 };
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const message = (text) => { $('msg').textContent = text; };

function control(parent, label, value, min, max, step, change, allowExpand = false) {
  const row = document.createElement('div');
  row.className = 'sl';
  const top = document.createElement('div'), title = document.createElement('span'), output = document.createElement('output');
  title.textContent = label; output.textContent = String(value); top.append(title, output);
  const controls = document.createElement('div'); controls.className = 'sl-controls';
  let sliderMin = min, sliderMax = max;
  const slider = document.createElement('input');
  slider.type = 'range'; slider.min = min; slider.max = max; slider.step = step; slider.value = value;
  const number = document.createElement('input');
  number.type = 'number'; number.min = allowExpand ? 1e-12 : min;
  if (!allowExpand) number.max = max;
  number.step = step === 1 ? 1 : 'any'; number.value = value;
  number.setAttribute('aria-label', label);
  const update = (raw) => {
    const v = Number(raw);
    if (!Number.isFinite(v) || (allowExpand ? v <= 0 : v < min || v > max)) return false;
    if (allowExpand) {
      sliderMin = Math.min(sliderMin, v); sliderMax = Math.max(sliderMax, v);
      slider.min = sliderMin; slider.max = sliderMax;
    }
    slider.value = v; number.value = v; output.textContent = String(v); change(v); return true;
  };
  slider.addEventListener('input', () => update(slider.value));
  number.addEventListener('change', () => {
    if (!update(number.value)) number.value = slider.value;
  });
  controls.append(slider, number);
  row.append(top, controls); parent.append(row);
}

function setupSynthetic() {
  const el = $('synthControls'); el.replaceChildren();
  for (const [key, label, min, max, step] of [
    ['sigma', 'Noise', 0, 0.05, 0.001], ['outlierRate', 'Outlier rate', 0, 0.03, 0.001],
    ['spacing', 'Point spacing', 0.03, 0.2, 0.01], ['seed', 'Seed', 1, 100, 1],
  ]) control(el, label, synth[key], min, max, step, (v) => { synth[key] = v; });
}

function objectParams(index, key) {
  let perAlgorithm = paramsByObject.get(index);
  if (!perAlgorithm) { perAlgorithm = {}; paramsByObject.set(index, perAlgorithm); }
  if (!perAlgorithm[key]) perAlgorithm[key] = { ...paramsByAlgo[key] };
  return perAlgorithm[key];
}

function paramsForScope() {
  return parameterObjectIndex === null
    ? paramsByAlgo[algorithm]
    : paramsByObject.get(parameterObjectIndex)?.[algorithm] || paramsByAlgo[algorithm];
}

function renderParameterScopes() {
  const select = $('paramScope'); select.replaceChildren();
  const global = document.createElement('option'); global.value = ''; global.textContent = 'All objects (global defaults)'; select.append(global);
  data.forEach((polyline, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    const customized = paramsByObject.has(index) ? ' — custom settings' : '';
    option.textContent = `${polyline.name || `Polyline ${index + 1}`} (${index + 1})${customized}`;
    select.append(option);
  });
  select.value = parameterObjectIndex === null ? '' : String(parameterObjectIndex);
}

function setupParameters() {
  params = paramsForScope();
  $('paramScope').value = parameterObjectIndex === null ? '' : String(parameterObjectIndex);
  $('tuneObject').disabled = parameterObjectIndex === null || tuning;
  $('resetObject').disabled = parameterObjectIndex === null || !paramsByObject.has(parameterObjectIndex) || tuning;
  $('algoTabs').replaceChildren();
  for (const [key, info] of Object.entries(ALGORITHMS)) {
    const b = document.createElement('button'); b.textContent = info.name;
    b.classList.toggle('on', key === algorithm);
    b.addEventListener('click', () => { algorithm = key; params = paramsForScope(); clearAnimation(); setupParameters(); updateMessage(); draw(); table(); });
    $('algoTabs').append(b);
  }
  $('algoBlurb').textContent = ALGORITHMS[algorithm].blurb;
  $('sliders').replaceChildren();
  for (const def of PARAM_DEFS.filter((d) => d.algos.includes(algorithm))) {
    if (def.type === 'bool') {
      const label = document.createElement('label'), input = document.createElement('input');
      label.className = 'row'; input.type = 'checkbox'; input.checked = params[def.key];
      input.addEventListener('change', () => {
        const hadObjectSettings = parameterObjectIndex !== null && paramsByObject.has(parameterObjectIndex);
        const target = parameterObjectIndex === null ? paramsByAlgo[algorithm] : objectParams(parameterObjectIndex, algorithm);
        target[def.key] = input.checked; params = target;
        if (parameterObjectIndex !== null && !hadObjectSettings) {
          renderParameterScopes();
          $('resetObject').disabled = false;
        }
        recompute();
      });
      label.append(input, document.createTextNode(def.label)); $('sliders').append(label);
    } else {
      const min = def.min * (def.scale ? unit : 1), max = def.max * (def.scale ? unit : 1);
      const step = def.step || (max - min) / 200;
      control($('sliders'), def.label, params[def.key], min, max, step, (v) => {
        const hadObjectSettings = parameterObjectIndex !== null && paramsByObject.has(parameterObjectIndex);
        const target = parameterObjectIndex === null ? paramsByAlgo[algorithm] : objectParams(parameterObjectIndex, algorithm);
        target[def.key] = v;
        params = target;
        if (def.global) {
          const targets = parameterObjectIndex === null
            ? Object.values(paramsByAlgo)
            : Object.keys(ALGORITHMS).map((key) => objectParams(parameterObjectIndex, key));
          for (const target of targets) target[def.key] = v;
        }
        if (parameterObjectIndex !== null && !hadObjectSettings) {
          renderParameterScopes();
          $('resetObject').disabled = false;
        }
        recompute();
      }, def.key === 'tol');
    }
  }
}

function setData(next, name, projection = null, originalShape = null, originalDbf = null, companions = [], original3dm = null) {
  data = next; prj = projection;
  sourceShape = originalShape; sourceDbf = originalDbf; sourceCompanions = companions;
  source3dm = original3dm; sourceWarnings = original3dm?.warnings || [];
  paramsByObject = new Map(); parameterObjectIndex = null;
  viewport = null; selected = null;
  included = new Set(data.map((_, i) => i));
  selectedObjects = new Set();
  const points = data.flatMap((p) => p.pts);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of points) { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); }
  unit = Math.max(maxX - minX, maxY - minY) / 30 || 1;
  paramsByAlgo = Object.fromEntries(Object.keys(ALGORITHMS).map((key) => [key, defaultParams(unit)]));
  params = paramsByAlgo[algorithm];
  renderParameterScopes();
  $('dataInfo').textContent = original3dm
    ? `${name}: ${data.length} supported objects, ${points.length} points, ${original3dm.unitName}`
    : `${name}: ${data.length} polylines, ${points.length} points`;
  $('dlFit').textContent = original3dm ? '⬇ Fitted (.3dm)' : '⬇ Fitted (.zip shp)';
  $('dlIn').textContent = original3dm ? '⬇ Input subset (.3dm)' : '⬇ Input (.zip shp)';
  $('aPoly').replaceChildren();
  data.forEach((p, i) => { const o = document.createElement('option'); o.value = i; o.textContent = p.name || `Polyline ${i + 1}`; $('aPoly').append(o); });
  renderElements(); setupParameters(); recompute();
}

function selectedIndices() {
  return data.map((_, i) => i).filter((i) => included.has(i));
}

function renderElements() {
  const list = $('elements'); list.replaceChildren();
  data.forEach((pl, i) => {
    if (!included.has(i)) return;
    const item = document.createElement('button'); item.type = 'button'; item.className = 'element';
    item.setAttribute('aria-pressed', String(selectedObjects.has(i)));
    item.addEventListener('click', (event) => {
      selectObjects([i], event.shiftKey || event.ctrlKey || event.metaKey, event.altKey);
    });
    const name = document.createElement('span'); name.textContent = pl.name || `Polyline ${i + 1}`;
    const count = document.createElement('span'); count.className = 'element-count'; count.textContent = `${pl.pts.length} pts`;
    item.append(name, count); list.append(item);
  });
  $('addSelected').disabled = ![...selectedObjects].some((i) => !included.has(i));
  $('removeSelected').disabled = ![...selectedObjects].some((i) => included.has(i));
}

function selectObjects(indices, additive = false, subtract = false) {
  const next = additive || subtract ? new Set(selectedObjects) : new Set();
  for (const index of indices) {
    if (subtract) next.delete(index);
    else next.add(index);
  }
  selectedObjects = next;
  renderElements(); draw();
}

function setIncluded(next) {
  included = next;
  selected = null; clearAnimation(); renderElements(); recompute();
}

function selectedPolylines() {
  return selectedIndices().map((i) => data[i]);
}

async function recompute() {
  const current = ++revision;
  fitIndices = selectedIndices();
  const fittingData = fitIndices.map((i) => data[i]);
  results = {}; clearAnimation(); table(); draw(); message('Fitting…');
  await frame();
  try {
    const next = {};
    for (const key of Object.keys(ALGORITHMS)) {
      if (current !== revision) return;
      next[key] = fitDataset(key, fittingData, (_, index) => paramsByObject.get(fitIndices[index])?.[key] || paramsByAlgo[key]);
      await frame();
    }
    if (current !== revision) return;
    results = next; updateMessage(); table(); draw();
  } catch (e) { message(`Fitting failed: ${e.message}`); }
}

function updateMessage() {
  const notices = sourceWarnings.slice();
  if (!fitIndices.length) {
    notices.push('Select at least one input element to fit and export.');
    message(notices.join(' '));
    return;
  }
  message(notices.join(' '));
}

function table() {
  const el = $('cmp'); el.replaceChildren();
  const head = document.createElement('tr');
  for (const text of ['Algorithm', 'Segments', 'Lines', 'Arcs', 'RMS', 'Max deviation', 'Time (ms)']) {
    const th = document.createElement('th'); th.textContent = text; head.append(th);
  }
  const thead = document.createElement('thead'); thead.append(head); el.append(thead);
  const body = document.createElement('tbody');
  for (const [key, info] of Object.entries(ALGORITHMS)) {
    if (!results[key]) continue;
    const s = results[key].stats, row = document.createElement('tr');
    row.classList.toggle('sel', key === algorithm);
    for (const value of [info.name, s.segs, s.lines, s.arcs, s.rms.toPrecision(3), s.maxErr.toPrecision(3), s.ms.toFixed(1)]) {
      const td = document.createElement('td'); td.textContent = value; row.append(td);
    }
    row.addEventListener('click', () => { algorithm = key; params = paramsForScope(); clearAnimation(); setupParameters(); updateMessage(); table(); draw(); });
    body.append(row);
  }
  el.append(body);
}

function draw() {
  const width = canvas.clientWidth, height = canvas.clientHeight, dpr = window.devicePixelRatio || 1;
  if (!width || !height || !data.length) return;
  canvas.width = width * dpr; canvas.height = height * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (!viewport) { viewport = fitView(data, width, height); baseScale = viewport.scale; }
  const x = (v) => width / 2 + (v - viewport.cx) * viewport.scale;
  const y = (v) => height / 2 - (v - viewport.cy) * viewport.scale;
  data.forEach((pl, i) => {
    ctx.globalAlpha = selectedObjects.has(i) ? 0.7 : included.has(i) ? 0.22 : 0.1;
    ctx.beginPath();
    pl.pts.forEach(([px, py], k) => k ? ctx.lineTo(x(px), y(py)) : ctx.moveTo(x(px), y(py)));
    if (pl.closed) { ctx.closePath(); ctx.fillStyle = '#4c9aff'; ctx.fill(); }
    ctx.strokeStyle = selectedObjects.has(i) ? '#54d4db' : '#78b5ff'; ctx.lineWidth = selectedObjects.has(i) ? 2 : 1;
    ctx.stroke();
  });
  ctx.globalAlpha = 1;
  if ($('aPts').checked) {
    for (let i = 0; i < data.length; i++) {
      ctx.globalAlpha = included.has(i) ? 0.55 : 0.07;
      ctx.fillStyle = '#c4ccd5';
      for (const p of data[i].pts) ctx.fillRect(x(p[0]) - 1, y(p[1]) - 1, 2, 2);
    }
  }
  ctx.globalAlpha = 1;
  const segments = visibleSegments();
  if (selected && !segments.includes(selected)) selected = null;
  for (const s of segments) {
    ctx.strokeStyle = s === selected ? '#ffffff' : s.connector ? '#e27070' : s.type === 'arc' ? '#f5ae50' : '#4c9aff';
    ctx.lineWidth = s === selected ? 4 : 2;
    ctx.beginPath();
    if (s.type === 'arc') ctx.arc(x(s.cx), y(s.cy), s.r * viewport.scale, -s.a0, -(s.a0 + s.sweep), s.sweep > 0);
    else { ctx.moveTo(x(s.x0), y(s.y0)); ctx.lineTo(x(s.x1), y(s.y1)); }
    ctx.stroke();
  }
  const deviations = $('showDeviation').checked ? objectDeviations() : [];
  $('deviationInfo').hidden = !deviations.length;
  for (const deviation of deviations) {
    ctx.strokeStyle = '#fff06a'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(x(deviation.input[0]), y(deviation.input[1]));
    ctx.lineTo(x(deviation.fit[0]), y(deviation.fit[1])); ctx.stroke();
    ctx.fillStyle = '#fff06a'; ctx.beginPath();
    ctx.arc(x(deviation.input[0]), y(deviation.input[1]), 4, 0, Math.PI * 2); ctx.fill();
    const label = Number(deviation.distance.toPrecision(4)).toLocaleString(undefined, { maximumSignificantDigits: 4 });
    ctx.font = '12px system-ui'; ctx.lineWidth = 3; ctx.strokeStyle = '#0f1318';
    ctx.strokeText(label, x(deviation.fit[0]) + 6, y(deviation.fit[1]) - 6);
    ctx.fillText(label, x(deviation.fit[0]) + 6, y(deviation.fit[1]) - 6);
  }
  if (deviations.length) $('deviationInfo').textContent =
    `Maximum deviation for ${deviations.length} object${deviations.length === 1 ? '' : 's'} (input units)`;
  if (drag?.mode === 'select' && drag.moved) {
    const [sx, sy] = drag.start, [ex, ey] = drag.current;
    ctx.strokeStyle = ex < sx ? '#54d4db' : '#4c9aff'; ctx.fillStyle = ex < sx ? '#54d4db22' : '#4c9aff22';
    ctx.lineWidth = 1; ctx.setLineDash(ex < sx ? [5, 3] : []);
    ctx.fillRect(sx, sy, ex - sx, ey - sy); ctx.strokeRect(sx, sy, ex - sx, ey - sy); ctx.setLineDash([]);
  }
  $('legend').textContent = 'Points · blue: lines · orange: arcs · red: connectors';
  const measure = (v) => Number(v.toPrecision(6)).toLocaleString(undefined, { maximumSignificantDigits: 6 });
  $('selection').textContent = selected
    ? `${selected.connector ? 'Connector' : selected.type === 'arc' ? 'Arc' : 'Line'} | Length: ${measure(segmentLength(selected))} input units${selected.type === 'arc' ? ` | Radius: ${measure(selected.r)} input units` : ''} | Max deviation: ${measure(selected.err)}`
    : `${selectedObjects.size} object${selectedObjects.size === 1 ? '' : 's'} selected. Drag a window; Shift adds, Alt removes.`;
  $('selection').title = 'Planar measurements in the original coordinate units, not converted to metres or geodesic distances.';
}

function visibleSegments() {
  const index = Number($('aPoly').value);
  return fitIndices.flatMap((dataIndex, i) => {
    const result = results[algorithm]?.per[i];
    if (!result) return [];
    return animation && dataIndex === index ? animation.steps[animation.index]?.segs || [] : result.segs;
  });
}

function objectDeviations() {
  const deviations = [];
  for (let i = 0; i < fitIndices.length; i++) {
    const fitted = results[algorithm]?.per[i];
    if (!fitted) continue;
    let best = null;
    for (const s of fitted.segs) {
      if (s.deviation && (!best || s.deviation.distance > best.distance)) best = s.deviation;
    }
    if (best) deviations.push(best);
  }
  return deviations;
}

function zoom(factor, anchor = [canvas.clientWidth / 2, canvas.clientHeight / 2]) {
  if (!viewport) return;
  viewport = zoomView(viewport, factor, anchor, canvas.clientWidth, canvas.clientHeight, baseScale);
  draw();
}

function canvasPoint(event) {
  const box = canvas.getBoundingClientRect();
  return [event.clientX - box.left, event.clientY - box.top];
}

canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1);
  zoom(Math.exp(-Math.max(-500, Math.min(500, delta)) * 0.002), canvasPoint(event));
}, { passive: false });
canvas.addEventListener('pointerdown', (event) => {
  if ((event.button !== 0 && event.button !== 1) || drag || !viewport) return;
  event.preventDefault();
  canvas.focus(); canvas.setPointerCapture(event.pointerId);
  const start = canvasPoint(event);
  drag = { id: event.pointerId, start, current: start, view: viewport, moved: false,
    mode: event.button === 1 ? 'pan' : canvasMode,
    additive: event.shiftKey || event.ctrlKey || event.metaKey, subtract: event.altKey };
});
canvas.addEventListener('pointermove', (event) => {
  if (!drag || drag.id !== event.pointerId) return;
  const p = canvasPoint(event), dx = p[0] - drag.start[0], dy = p[1] - drag.start[1];
  drag.current = p;
  if (Math.hypot(dx, dy) > 4) drag.moved = true;
  if (drag.moved) {
    if (drag.mode === 'pan') { viewport = panView(drag.view, dx, dy); canvas.classList.add('dragging'); }
    draw();
  }
});
canvas.addEventListener('pointerup', (event) => {
  if (!drag || drag.id !== event.pointerId) return;
  const current = canvasPoint(event), finished = drag;
  drag = null; canvas.classList.remove('dragging'); canvas.releasePointerCapture(event.pointerId);
  if (finished.mode === 'select') {
    const world = (p) => toWorld(viewport, p, canvas.clientWidth, canvas.clientHeight);
    if (finished.moved) {
      selectObjects(objectsInWindow(data, world(finished.start), world(current), current[0] < finished.start[0]),
        finished.additive, finished.subtract);
    } else {
      const p = world(current), index = pickPolyline(data, p, 8 / viewport.scale);
      selected = pickSegment(visibleSegments(), p, 8 / viewport.scale);
      selectObjects(index < 0 ? [] : [index], finished.additive, finished.subtract);
    }
  } else draw();
});
const cancelDrag = () => { if (drag) { drag = null; canvas.classList.remove('dragging'); draw(); } };
canvas.addEventListener('pointercancel', cancelDrag);
canvas.addEventListener('lostpointercapture', cancelDrag);
$('zoomIn').onclick = () => zoom(1.5);
$('zoomOut').onclick = () => zoom(1 / 1.5);
$('fitView').onclick = () => { viewport = null; draw(); };
$('showDeviation').onchange = draw;
$('selectMode').onclick = () => setCanvasMode('select');
$('panMode').onclick = () => setCanvasMode('pan');
function setCanvasMode(mode) {
  canvasMode = mode;
  canvas.classList.toggle('pan-mode', mode === 'pan');
  $('selectMode').setAttribute('aria-pressed', String(mode === 'select'));
  $('panMode').setAttribute('aria-pressed', String(mode === 'pan'));
}
canvas.addEventListener('keydown', (event) => {
  if (!viewport) return;
  const pans = { ArrowLeft: [40, 0], ArrowRight: [-40, 0], ArrowUp: [0, 40], ArrowDown: [0, -40] };
  if (event.key === '+' || event.key === '=') zoom(1.5);
  else if (event.key === '-') zoom(1 / 1.5);
  else if (event.key.toLowerCase() === 'f') { viewport = null; draw(); }
  else if (event.key === 'Escape') { selected = null; selectObjects([]); }
  else if (pans[event.key]) { viewport = panView(viewport, ...pans[event.key]); draw(); }
  else return;
  event.preventDefault();
});

function clearAnimation() {
  clearInterval(timer); timer = null; animation = null;
  $('aToggle').textContent = '▶ Animate'; $('aSlider').value = 0; $('aSlider').max = 0;
  $('aMsg').textContent = 'Press Animate to watch the selected algorithm work through the selected polyline.';
}
function showStep(index) {
  if (!animation) return;
  animation.index = Math.max(0, Math.min(index, animation.steps.length - 1));
  $('aSlider').value = animation.index;
  $('aMsg').textContent = `${animation.index + 1}/${animation.steps.length}: ${animation.steps[animation.index].msg}${animation.truncated ? ' (some trials omitted)' : ''}`;
  draw();
}
function startAnimation() {
  if (!animation) {
    const index = Number($('aPoly').value);
    if (!included.has(index)) {
      $('aMsg').textContent = 'Select this input element before animating its fit.';
      return;
    }
    const polyline = data[index];
    const result = fitPolyline(algorithm, polyline.pts, paramsByObject.get(index)?.[algorithm] || paramsByAlgo[algorithm], true, polyline.closed);
    if (!result.steps.length) return;
    animation = { steps: result.steps, truncated: result.truncated, index: 0 };
    $('aSlider').max = result.steps.length - 1; showStep(0);
  }
  if (timer) { clearInterval(timer); timer = null; $('aToggle').textContent = '▶ Animate'; return; }
  if (animation.index === animation.steps.length - 1) showStep(0);
  $('aToggle').textContent = '⏸ Pause';
  timer = setInterval(() => {
    if (animation.index >= animation.steps.length - 1) { clearInterval(timer); timer = null; $('aToggle').textContent = '▶ Animate'; return; }
    showStep(animation.index + 1);
  }, Math.max(20, 600 - Number($('aSpeed').value) * 5.7));
}

function download(bytes, name, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type })), a = document.createElement('a');
  a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function exportAction(fn) {
  try {
    if (!results[algorithm]) throw new Error('Wait for fitting to finish.');
    if (!fitIndices.length) throw new Error('Select at least one input element to export.');
    const warning = await fn(); if (warning) message(warning); else updateMessage();
  }
  catch (e) { message(`Export failed: ${e.message}`); }
}
$('dlJson').onclick = () => exportAction(() => download(JSON.stringify({ algorithm, params, polylines: results[algorithm].per.map((r, i) => ({ name: data[fitIndices[i]].name, sourceIndex: fitIndices[i], segments: r.segs })) }, null, 2), 'fit.json', 'application/json'));
$('dlIn').onclick = () => exportAction(() => {
  if (source3dm) {
    return loadRhino3dm().then((rhino) => {
      const result = exportInput3dm(rhino, source3dm, data, fitIndices);
      download(result.bytes, 'input-subset.3dm', 'application/octet-stream');
      return result.warnings.join(' ');
    });
  }
  if (sourceShape) {
    const result = zipInputSubset(sourceShape, sourceDbf, data, fitIndices, sourceCompanions, 'input');
    download(result.archive, 'input.zip', 'application/zip');
    return result.warnings.join(' ');
  }
  download(zipShapefile(fitIndices.map((i) => ({ parts: [data[i].pts], attrs: { PLINE: i + 1 } })), FIT_FIELDS, null, 'input'), 'input.zip', 'application/zip');
});
$('dlFit').onclick = () => exportAction(() => {
  if (source3dm) {
    return loadRhino3dm().then((rhino) => {
      const result = exportFitted3dm(rhino, source3dm, data, fitIndices, results[algorithm], params.tol);
      download(result.bytes, 'fitted.3dm', 'application/octet-stream');
      return result.warnings.join(' ');
    });
  }
  const records = results[algorithm].per.flatMap((r, i) => {
    const source = data[fitIndices[i]];
    return r.segs.map((s) => {
      const tolerance = s.tol ?? params.tol;
      const points = segmentPoints(s, s.type === 'arc' ? Math.min(tolerance / 4, tolerance - s.err) : tolerance / 4);
      const approximation = s.type === 'arc' ? 2 * s.r * Math.sin(s.sweep / (4 * (points.length - 1))) ** 2 : 0;
      return {
        parts: [points], sourceRecordIndex: source.sourceRecordIndex,
        attrs: { PLINE: (source.sourceRecordIndex ?? fitIndices[i]) + 1, TYPE: s.connector ? 'join' : s.type, RADIUS: s.r, SWEEP_DEG: s.sweep == null ? null : s.sweep * 180 / Math.PI, MAX_ERR: s.err + approximation },
      };
    });
  });
  const result = zipShapefile(records, FIT_FIELDS, prj, 'fit', {
    sourceDbf, companions: sourceCompanions, sourceShapeType: sourceShape?.shapeType, returnWarnings: true,
  });
  download(result.archive, 'fit.zip', 'application/zip');
  return result.warnings.join(' ');
});

$('file').addEventListener('change', async (event) => {
  try {
    const files = Array.from(event.target.files), zip = files.find((f) => f.name.toLowerCase().endsWith('.zip'));
    let entries;
    if (zip) entries = await readZip(await zip.arrayBuffer());
    else entries = await Promise.all(files.map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })));
    const threeDmFiles = entries.filter((f) => f.name.toLowerCase().endsWith('.3dm'));
    const shapes = entries.filter((f) => f.name.toLowerCase().endsWith('.shp'));
    if (threeDmFiles.length) {
      if (threeDmFiles.length !== 1 || shapes.length) throw new Error('Select one 3DM file or one shapefile, not both.');
      const file = threeDmFiles[0], rhino = await loadRhino3dm(), parsed = read3dm(rhino, file.data);
      if (!parsed.polylines.length) {
        throw new Error(parsed.warnings.join(' ') || 'This 3DM file has no supported horizontal curves to fit.');
      }
      setData(parsed.polylines, file.name, null, null, null, [], {
        bytes: file.data.slice(), unitName: parsed.unitName, unsupportedCount: parsed.unsupportedCount,
        coordinatePrecision: parsed.coordinatePrecision, warnings: parsed.warnings,
      });
      return;
    }
    if (shapes.length !== 1) throw new Error('Select exactly one .shp file (or a zip containing one).');
    const shp = shapes[0], stem = shp.name.slice(0, -4), lowerStem = stem.toLowerCase();
    const sourceShape = parseShp(shp.data.buffer.slice(shp.data.byteOffset, shp.data.byteOffset + shp.data.byteLength));
    const dbfEntry = entries.find((f) => f.name.toLowerCase() === `${lowerStem}.dbf`);
    const sourceDbf = dbfEntry
      ? parseDbf(dbfEntry.data.buffer.slice(dbfEntry.data.byteOffset, dbfEntry.data.byteOffset + dbfEntry.data.byteLength))
      : null;
    if (sourceDbf && sourceDbf.records.length !== sourceShape.records.length) {
      throw new Error(`The DBF has ${sourceDbf.records.length} rows but the SHP has ${sourceShape.records.length} records; their attributes cannot be safely matched.`);
    }
    const companions = entries.filter((f) => f.name.toLowerCase().startsWith(`${lowerStem}.`))
      .filter((f) => !['.shp', '.shx', '.dbf'].includes(f.name.slice(stem.length).toLowerCase()))
      .map((f) => ({ suffix: f.name.slice(stem.length), data: f.data }));
    const projection = companions.find((f) => f.suffix.toLowerCase() === '.prj');
    setData(sourceShape.polylines, shp.name, projection?.data || null, sourceShape, sourceDbf, companions);
  } catch (e) { message(`Upload failed: ${e.message}`); }
  finally { event.target.value = ''; }
});

async function tune(keys, objectIndex = null) {
  if (tuning) return;
  if (objectIndex === null && !fitIndices.length) { $('tuneMsg').textContent = 'Select at least one input element to tune.'; return; }
  tuning = true; stopTune = false; $('tuneStop').disabled = false; $('tuneSel').disabled = $('tuneAll').disabled = true;
  $('tuneObject').disabled = $('resetObject').disabled = true;
  const startRevision = revision;
  const targets = objectIndex === null ? selectedPolylines() : [data[objectIndex]];
  let finalStats = null;
  try {
    for (const key of keys) {
      const objectName = objectIndex === null ? '' : `${data[objectIndex].name || `Polyline ${objectIndex + 1}`} · `;
      $('tuneMsg').textContent = `Tuning ${objectName}${ALGORITHMS[key].name}…`;
      await frame();
      const base = objectIndex === null ? paramsByAlgo[key] : objectParams(objectIndex, key);
      const result = await autotune(key, targets, base, { unit, iterations: 40,
        shouldStop: () => stopTune || revision !== startRevision,
        onProgress: (progress) => { $('tuneProg').value = progress; } });
      if (stopTune || revision !== startRevision) break;
      if (objectIndex === null) paramsByAlgo[key] = result.params;
      else paramsByObject.get(objectIndex)[key] = result.params;
      if (key === algorithm && (objectIndex === null ? parameterObjectIndex === null : parameterObjectIndex === objectIndex)) {
        params = result.params;
      }
      finalStats = result.stats;
    }
    if (stopTune || revision !== startRevision) $('tuneMsg').textContent = 'Tuning stopped.';
    else if (objectIndex === null) $('tuneMsg').textContent = 'Tuning complete for selected-object defaults.';
    else $('tuneMsg').textContent = `${data[objectIndex].name || `Polyline ${objectIndex + 1}`} tuned (${finalStats?.segs ?? 0} segments); other objects are unchanged.`;
    renderParameterScopes(); setupParameters(); recompute();
  } catch (e) { $('tuneMsg').textContent = `Tuning failed: ${e.message}`; }
  finally {
    tuning = false; $('tuneStop').disabled = true; $('tuneSel').disabled = $('tuneAll').disabled = false;
    $('tuneObject').disabled = parameterObjectIndex === null;
    $('resetObject').disabled = parameterObjectIndex === null || !paramsByObject.has(parameterObjectIndex);
  }
}
$('btnSynth').onclick = () => setData(generateSynthetic(synth), 'Synthetic');
$('addSelected').onclick = () => setIncluded(new Set([...included, ...selectedObjects]));
$('removeSelected').onclick = () => setIncluded(new Set([...included].filter((i) => !selectedObjects.has(i))));
$('selectAll').onclick = () => setIncluded(new Set(data.map((_, i) => i)));
$('selectNone').onclick = () => setIncluded(new Set());
$('paramScope').onchange = () => {
  parameterObjectIndex = $('paramScope').value === '' ? null : Number($('paramScope').value);
  params = paramsForScope(); clearAnimation(); setupParameters(); recompute();
};
$('btnReset').onclick = () => {
  if (parameterObjectIndex === null) {
    params = defaultParams(unit); paramsByAlgo[algorithm] = params;
  } else {
    const overrides = paramsByObject.get(parameterObjectIndex);
    if (overrides) {
      delete overrides[algorithm];
      if (!Object.keys(overrides).length) paramsByObject.delete(parameterObjectIndex);
    }
    params = paramsForScope();
  }
  renderParameterScopes(); setupParameters(); recompute();
};
$('tuneSel').onclick = () => tune([algorithm]);
$('tuneAll').onclick = () => tune(Object.keys(ALGORITHMS));
$('tuneObject').onclick = () => {
  if (parameterObjectIndex === null) { $('tuneMsg').textContent = 'Choose an object in “Fit settings for” before tuning one object.'; return; }
  tune([algorithm], parameterObjectIndex);
};
$('resetObject').onclick = () => {
  if (parameterObjectIndex === null) return;
  paramsByObject.delete(parameterObjectIndex); params = paramsForScope();
  $('tuneMsg').textContent = 'Object-specific settings cleared; global defaults are restored for this object.';
  renderParameterScopes(); setupParameters(); recompute();
};
$('tuneStop').onclick = () => { stopTune = true; };
$('aToggle').onclick = startAnimation;
$('aBack').onclick = () => showStep((animation?.index || 0) - 1);
$('aFwd').onclick = () => showStep((animation?.index || 0) + 1);
$('aSlider').oninput = (e) => showStep(Number(e.target.value));
$('aPoly').onchange = () => { clearAnimation(); draw(); };
$('aPts').onchange = draw;
window.addEventListener('resize', draw);
setupSynthetic(); setData(generateSynthetic(synth), 'Synthetic');
