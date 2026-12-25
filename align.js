'use strict';
// Compara o audio de estudio com o audio do clipe e devolve um mapa
// "posicao da musica -> deslocamento no video". Roda num worker thread para nao
// travar o Folia.

const { parentPort, workerData, isMainThread } = require('worker_threads');

const RATE = 8000;
const HOP = 80; // 10 ms
const FRAME = 512;
const FPS = RATE / HOP;
const BANDS = 16;
const BLOCK = 25; // 0,25 s
const REACH = 15; // 0,15 s para cada lado
const MIN_MATCH = 0.15; // musica errada fica perto de 0,02; a certa passa de 0,5

function makeFFT(n) {
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  const bits = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) rev[i] = (rev[i >> 1] >> 1) | ((i & 1) << (bits - 1));

  return function fft(re, im) {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size *= 2) {
      const half = size / 2;
      const step = n / size;
      for (let s = 0; s < n; s += size) {
        for (let k = 0, t = 0; k < half; k++, t += step) {
          const a = s + k;
          const b = a + half;
          const xr = re[b] * cos[t] + im[b] * sin[t];
          const xi = im[b] * cos[t] - re[b] * sin[t];
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  };
}

const ffts = new Map();
function getFFT(n) {
  if (!ffts.has(n)) ffts.set(n, makeFFT(n));
  return ffts.get(n);
}

// Ataques por faixa de frequencia: resiste a volume, EQ e ruido por cima.
function features(pcm) {
  const frames = Math.max(0, Math.floor((pcm.length - FRAME) / HOP) + 1);
  const edges = [];
  for (let i = 0; i <= BANDS; i++) edges.push(Math.floor(4 * Math.pow(64, i / BANDS)));
  const win = new Float64Array(FRAME);
  for (let i = 0; i < FRAME; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1));
  const fft = getFFT(FRAME);
  const re = new Float64Array(FRAME);
  const im = new Float64Array(FRAME);
  const out = Array.from({ length: BANDS }, () => new Float32Array(Math.max(0, frames - 1)));
  const prev = new Float64Array(BANDS);

  for (let f = 0; f < frames; f++) {
    const at = f * HOP;
    for (let i = 0; i < FRAME; i++) { re[i] = pcm[at + i] * win[i]; im[i] = 0; }
    fft(re, im);
    for (let b = 0; b < BANDS; b++) {
      let sum = 0;
      for (let k = edges[b]; k < edges[b + 1]; k++) sum += Math.hypot(re[k], im[k]);
      const v = Math.log1p((20 * sum) / (edges[b + 1] - edges[b]));
      if (f > 0) out[b][f - 1] = Math.max(0, v - prev[b]);
      prev[b] = v;
    }
  }
  for (const row of out) {
    let mean = 0;
    for (const v of row) mean += v;
    mean /= row.length || 1;
    let varSum = 0;
    for (const v of row) varSum += (v - mean) * (v - mean);
    const std = Math.sqrt(varSum / (row.length || 1)) + 1e-6;
    for (let i = 0; i < row.length; i++) row[i] = (row[i] - mean) / std;
  }
  return out;
}

// Duas faixas reais viajam num FFT complexo; a parte real da correlacao e a soma das duas.
function spectra(rows, from, to, n) {
  const fft = getFFT(n);
  const out = [];
  for (let b = 0; b < BANDS; b += 2) {
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    re.set(rows[b].subarray(from, to));
    im.set(rows[b + 1].subarray(from, to));
    fft(re, im);
    out.push([re, im]);
  }
  return out;
}

function correlate(sa, sv, n, length) {
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let p = 0; p < sa.length; p++) {
    const [ar, ai] = sa[p];
    const [vr, vi] = sv[p];
    for (let k = 0; k < n; k++) {
      re[k] += ar[k] * vr[k] + ai[k] * vi[k];
      im[k] -= ar[k] * vi[k] - ai[k] * vr[k]; // conjugado: usa FFT direta como inversa
    }
  }
  getFFT(n)(re, im);
  const scale = 1 / (n * BANDS * length);
  for (let k = 0; k < n; k++) re[k] *= scale;
  return re;
}

function topPeaks(corr, count) {
  const n = corr.length;
  const peaks = [];
  for (let c = 0; c < count; c++) {
    let best = -1;
    let value = -Infinity;
    for (let k = 0; k < n; k++) {
      if (corr[k] <= value) continue;
      let near = false;
      for (const p of peaks) if (Math.abs(p.k - k) < 50) near = true;
      if (!near) { value = corr[k]; best = k; }
    }
    if (best < 0) break;
    peaks.push({ k: best, lag: best < n / 2 ? best : best - n, value });
  }
  return peaks;
}

// Um corte no meio do clipe paga duas trocas; o do comeco e o do fim pagam so uma, e
// ai um refrao parecido passava por corte. Exige deles a mesma prova dos outros.
// "other" pode deslizar um pouco, como o proprio caminho.
function dropWeakEdges(path, lags, score, need) {
  const end = path.length;
  const cut = (t) => Math.abs(lags[path[t]] - lags[path[t - 1]]) > 1;
  const gain = (from, to, other) => {
    let sum = 0;
    for (let t = from; t < to; t++) {
      let best = -Infinity;
      for (let i = Math.max(0, other - 3); i <= other + 3 && i < lags.length; i++) {
        if (Math.abs(lags[i] - lags[other]) <= 3 && score[i][t] > best) best = score[i][t];
      }
      sum += score[path[t]][t] - best;
    }
    return sum;
  };
  for (;;) {
    let a = 1;
    while (a < end && !cut(a)) a++;
    if (a >= end || gain(0, a, path[a]) >= need) break;
    path.fill(path[a], 0, a);
  }
  for (;;) {
    let b = end - 1;
    while (b > 0 && !cut(b)) b--;
    if (b === 0 || gain(b, end, path[b - 1]) >= need) break;
    path.fill(path[b - 1], b, end);
  }
}

function alignPcm(songPcm, videoPcm) {
  const A = features(songPcm);
  const V = features(videoPcm);
  const Ta = A[0].length;
  const Tv = V[0].length;
  if (Ta < 1000 || Tv < 1000) return { match: 0, segments: [] };

  const pool = [];
  const add = (lag, weight) => {
    const same = pool.find((p) => Math.abs(p.lag - lag) <= 6);
    if (!same) pool.push({ lag, weight, top: weight });
    else {
      same.weight += weight;
      if (weight > same.top) { same.top = weight; same.lag = lag; }
    }
  };

  // 1. Musica inteira contra o video inteiro.
  const nFull = 1 << Math.ceil(Math.log2(Ta + Tv));
  for (const p of topPeaks(correlate(spectra(A, 0, Ta, nFull), spectra(V, 0, Tv, nFull), nFull, Ta), 3)) add(p.lag, p.value * 6);

  // 2. Trechos de 15 s, para achar cortes e cenas extras no meio do clipe.
  const W = 1500;
  const n = 1 << Math.ceil(Math.log2(Tv + W));
  const sv = spectra(V, 0, Tv, n);
  for (let s = 0; s + W <= Ta; s += W / 2) {
    for (const p of topPeaks(correlate(spectra(A, s, s + W, n), sv, n, W), 2)) {
      if (p.value > 0.12) add(p.lag - s, p.value);
    }
  }
  // Ao vivo a musica pode andar um pouco mais rapida: cada candidato leva os vizinhos,
  // e o caminho desliza entre eles em vez de pular para outro refrao.
  const around = new Set();
  for (const p of pool.sort((a, b) => b.weight - a.weight).slice(0, 12)) {
    for (let d = -REACH; d <= REACH; d++) around.add(p.lag + d);
  }
  const lags = [...around].sort((a, b) => a - b);

  // 3. Melhor caminho no tempo; trocar de deslocamento custa caro para que
  //    refroes repetidos nao causem pulos falsos.
  const blocks = Math.floor(Ta / BLOCK);
  const L = lags.length;
  const score = lags.map((lag) => {
    const row = new Float64Array(blocks);
    for (let t = 0; t < blocks; t++) {
      let sum = 0;
      for (let f = t * BLOCK; f < (t + 1) * BLOCK; f++) {
        const g = f + lag;
        if (g < 0 || g >= Tv) continue;
        for (let b = 0; b < BANDS; b++) sum += A[b][f] * V[b][g];
      }
      row[t] = sum / (BANDS * BLOCK);
    }
    return row;
  });
  const SWITCH = 9; // em blocos de correlacao perfeita: uns 2-4 s de casamento real
  const SLIDE = 0.15;
  let cost = lags.map((_, i) => score[i][0]);
  const back = [];
  for (let t = 1; t < blocks; t++) {
    let best = 0;
    for (let i = 1; i < L; i++) if (cost[i] > cost[best]) best = i;
    const jump = cost[best] - SWITCH;
    const from = new Uint16Array(L);
    const next = new Array(L);
    for (let i = 0; i < L; i++) {
      let value = cost[i];
      let source = i;
      if (i > 0 && lags[i] - lags[i - 1] === 1 && cost[i - 1] - SLIDE > value) { value = cost[i - 1] - SLIDE; source = i - 1; }
      if (i + 1 < L && lags[i + 1] - lags[i] === 1 && cost[i + 1] - SLIDE > value) { value = cost[i + 1] - SLIDE; source = i + 1; }
      if (jump > value) { value = jump; source = best; }
      from[i] = source;
      next[i] = value + score[i][t];
    }
    back.push(from);
    cost = next;
  }
  let at = cost.indexOf(Math.max(...cost));
  const path = new Uint16Array(blocks);
  for (let t = blocks - 1; t >= 0; t--) {
    path[t] = at;
    if (t > 0) at = back[t - 1][at];
  }

  dropWeakEdges(path, lags, score, 2 * SWITCH);

  // Trechos entre cortes; dentro de cada um o deslocamento pode deslizar.
  const parts = [];
  let total = 0;
  for (let t = 0; t < blocks; t++) {
    const s = score[path[t]][t];
    total += s;
    const last = parts[parts.length - 1];
    if (last && Math.abs(lags[path[t]] - lags[path[t - 1]]) <= 1) { last.sum += s; last.to = t + 1; }
    else parts.push({ from: t, to: t + 1, sum: s });
  }
  const out = [];
  for (const p of parts) {
    // Trechos fracos ou curtos demais herdam o vizinho.
    if (p.sum / (p.to - p.from) < MIN_MATCH || p.to - p.from < 12) continue;
    for (let a = p.from; a < p.to;) {
      let b = a;
      let sum = 0;
      while (b < p.to && Math.abs(lags[path[b]] - lags[path[a]]) < 5) sum += lags[path[b++]];
      const offset = Math.round((sum / (b - a) / FPS) * 100) / 100;
      const last = out[out.length - 1];
      if (!last || Math.abs(last.offset - offset) >= 0.03) out.push({ from: out.length ? (a * BLOCK) / FPS : 0, offset });
      a = b;
    }
  }
  return { match: Math.round((total / blocks) * 1000) / 1000, segments: out };
}

module.exports = { alignPcm, MIN_MATCH, RATE };

if (!isMainThread && workerData && workerData.ytBgAlign) {
  try {
    const { song, video } = workerData;
    parentPort.postMessage({ ok: true, result: alignPcm(new Float32Array(song), new Float32Array(video)) });
  } catch (err) {
    parentPort.postMessage({ ok: false, error: err.message });
  }
}
