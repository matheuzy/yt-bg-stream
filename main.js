const http = require('http');
const https = require('https');
const { execFile, execFileSync } = require('child_process');
const { Worker } = require('worker_threads');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { buildQuery, cleanTitle, splitArtists, rankCandidates, pickReferences } = require('./matcher.js');
const { MIN_MATCH, RATE } = require('./align.js');

const PORT = 49281;
const VIDEO_ID = /^[\w-]{11}$/;
const CACHE_VERSION = 3; // aumenta quando o alinhamento melhora, para refazer as sincronias antigas
const DAY = 24 * 60 * 60 * 1000;

let server = null;
let resolvedCmd = null;
let ffmpegBin = null;
let workDir = path.join(os.tmpdir(), 'yt-bg-stream');
let store = { version: CACHE_VERSION, searches: {}, syncs: {} };
let saveTimer = null;
let log = () => {};
const infoCache = new Map();
const pending = new Map();
const children = new Set();

function ensureYtDlp() {
  if (resolvedCmd) return resolvedCmd;

  const localBin = path.join(__dirname, 'yt-dlp.exe');
  if (fs.existsSync(localBin)) {
    resolvedCmd = { bin: localBin, prefixArgs: [] };
    return resolvedCmd;
  }

  try {
    const out = execFileSync('where.exe', ['yt-dlp'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    const first = out.trim().split('\n')[0].trim();
    if (first && fs.existsSync(first)) {
      resolvedCmd = { bin: first, prefixArgs: [] };
      return resolvedCmd;
    }
  } catch (_) {}

  const home = os.homedir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

  const candidates = [
    path.join(localAppData, 'Programs', 'Python', 'Python311', 'Scripts', 'yt-dlp.exe'),
    path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'yt-dlp.exe'),
    path.join(home, 'scoop', 'shims', 'yt-dlp.exe'),
    path.join(appData, 'Python', 'Scripts', 'yt-dlp.exe'),
    'C:\\Windows\\System32\\yt-dlp.exe'
  ];

  for (const c of candidates) {
    if (fs.existsSync(c)) {
      resolvedCmd = { bin: c, prefixArgs: [] };
      return resolvedCmd;
    }
  }

  resolvedCmd = { bin: 'python', prefixArgs: ['-m', 'yt_dlp'] };
  return resolvedCmd;
}

function checkSponsorBlock(videoId) {
  if (!videoId) return Promise.resolve(null);
  const url = 'https://sponsor.ajay.app/api/skipSegments?videoID=' + encodeURIComponent(videoId) + '&categories=["music_offtopic","intro"]';
  return new Promise((resolve) => {
    const req = https.get(url, { timeout: 3000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve(null);
      }
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try {
          const arr = JSON.parse(body);
          if (Array.isArray(arr)) {
            for (let i = 0; i < arr.length; i++) {
              const seg = arr[i].segment;
              if (Array.isArray(seg) && seg[0] <= 2.5 && seg[1] > 1.5 && seg[1] <= 90) {
                return resolve({
                  offset: Math.round(seg[1] * 10) / 10,
                  method: 'SponsorBlock'
                });
              }
            }
          }
        } catch (_) {}
        resolve(null);
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

function fetchSubtitlesCues(subUrl) {
  if (!subUrl) return Promise.resolve([]);
  return new Promise((resolve) => {
    const req = https.get(subUrl, { timeout: 3500 }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        const cues = [];
        try {
          const subJson = JSON.parse(body);
          const events = Array.isArray(subJson.events) ? subJson.events : [];
          for (let j = 0; j < events.length; j++) {
            const ev = events[j];
            if (ev && Array.isArray(ev.segs) && typeof ev.tStartMs === 'number') {
              const txt = ev.segs.map((s) => s.utf8 || '').join('').replace(/\s+/g, ' ').trim();
              if (txt && txt.length >= 3 && txt.indexOf('[') === -1 && txt.indexOf('♪') === -1) {
                cues.push({
                  sec: Math.round((ev.tStartMs / 1000) * 10) / 10,
                  text: txt
                });
                if (cues.length >= 60) break;
              }
            }
          }
        } catch (_) {}
        resolve(cues);
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
  });
}

// Junta chamadas iguais que chegam ao mesmo tempo.
function once(key, run) {
  if (pending.has(key)) return pending.get(key);
  const p = Promise.resolve().then(run).finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
}

// No maximo 3 processos do yt-dlp por vez.
let running = 0;
const waiting = [];
function ytDlp(args, timeout) {
  return new Promise((resolve, reject) => {
    const start = () => {
      running++;
      const cmd = ensureYtDlp();
      const child = execFile(
        cmd.bin,
        cmd.prefixArgs.concat(['--no-warnings', '--no-playlist'], args),
        { timeout: timeout, windowsHide: true, maxBuffer: 40 * 1024 * 1024 },
        (err, stdout) => {
          children.delete(child);
          running--;
          if (waiting.length) waiting.shift()();
          if (err) {
            if (err.code === 'ENOENT') err.message = 'yt-dlp-not-found';
            return reject(err);
          }
          resolve(stdout);
        }
      );
      children.add(child);
    };
    if (running < 3) start();
    else waiting.push(start);
  });
}

function loadStore() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(workDir, 'cache.json'), 'utf8'));
    if (data && data.version === CACHE_VERSION) store = data;
  } catch (_) {}
}

function saveStore() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    for (const name of ['searches', 'syncs']) {
      const keys = Object.keys(store[name]);
      if (keys.length > 600) {
        keys.sort((a, b) => store[name][a].at - store[name][b].at);
        keys.slice(0, keys.length - 500).forEach((k) => { delete store[name][k]; });
      }
    }
    try {
      fs.mkdirSync(workDir, { recursive: true });
      const file = path.join(workDir, 'cache.json');
      fs.writeFileSync(file + '.tmp', JSON.stringify(store));
      fs.renameSync(file + '.tmp', file);
    } catch (_) {}
  }, 500);
}

function search(query, count) {
  return ytDlp(['--flat-playlist', '--dump-single-json', 'ytsearch' + count + ':' + query], 20000)
    .then((out) => JSON.parse(out).entries || []);
}

function songKey(song) {
  return [song.title, song.artist, Math.round(song.duration)].join('|').toLowerCase();
}

function findCandidates(song, mode) {
  const key = mode + '|' + songKey(song);
  const saved = store.searches[key];
  if (saved && Date.now() - saved.at < 14 * DAY) return Promise.resolve(saved.list);

  return once('search:' + key, async () => {
    const entries = await search(buildQuery(song.title, song.artist, mode), 12);
    let list = rankCandidates(entries, song, mode);
    // Nada convincente: tenta de novo sem o sufixo do modo.
    if (!list.length || list[0].score < 70) {
      const plain = splitArtists(song.artist)[0] + ' ' + cleanTitle(song.title);
      const more = await search(plain, 10).catch(() => []);
      list = rankCandidates(entries.concat(more), song, mode);
    }
    list = list.slice(0, 8);
    if (list.length) {
      store.searches[key] = { at: Date.now(), list: list };
      saveStore();
    }
    return list;
  });
}

function pickSubtitle(info) {
  const manual = info.subtitles || {};
  const auto = info.automatic_captions || {};
  const names = Object.keys(manual).filter((k) => k !== 'live_chat');
  const options = names.map((k) => manual[k]);
  // Das automaticas so serve a do idioma original; o resto e traducao de maquina.
  Object.keys(auto).filter((k) => /-orig$/.test(k)).forEach((k) => options.push(auto[k]));
  for (const list of options) {
    const item = Array.isArray(list) && list.find((f) => f.ext === 'json3' && f.url);
    if (item) return item.url;
  }
  return '';
}

// Altura maxima pedida pelo cliente; 1080 quando vem algo estranho.
const HEIGHTS = [480, 720, 1080, 1440, 2160];
const parseHeight = (value) => (HEIGHTS.includes(Number(value)) ? Number(value) : 1080);

function videoInfo(id, height, fresh) {
  const key = id + ':' + height;
  const cached = infoCache.get(key);
  if (!fresh && cached && Date.now() - cached.at < 45 * 60 * 1000) return Promise.resolve(cached);

  return once('info:' + key, async () => {
    // VP9 toca por placa de video em quase todo PC e existe em todas as alturas.
    const format = 'bestvideo[protocol=https]/best[ext=mp4][protocol=https]/18';
    const sort = 'hdr:sdr,res:' + height + ',fps,vcodec:vp9';
    const out = await ytDlp(['--dump-single-json', '-f', format, '-S', sort, 'https://www.youtube.com/watch?v=' + id], 25000);
    const raw = JSON.parse(out);
    const url = raw.url || (raw.requested_formats && raw.requested_formats[0] && raw.requested_formats[0].url) || '';
    if (url.indexOf('http') !== 0) throw new Error('no-direct-url');
    const info = {
      at: Date.now(),
      id: id,
      height: height,
      ext: raw.ext === 'webm' ? 'webm' : 'mp4',
      url: url,
      format: String(raw.format_id || '0').replace(/[^\w-]/g, ''),
      title: raw.title || '',
      channel: raw.channel || raw.uploader || '',
      duration: parseFloat(raw.duration) || 0,
      chapters: Array.isArray(raw.chapters) ? raw.chapters : [],
      subUrl: pickSubtitle(raw)
    };
    if (infoCache.size > 40) infoCache.delete(infoCache.keys().next().value);
    infoCache.set(key, info);
    return info;
  });
}

function findFfmpeg() {
  if (ffmpegBin) return ffmpegBin;
  const bundled = process.resourcesPath ? path.join(process.resourcesPath, 'ffmpeg-audio', 'ffmpeg.exe') : '';
  if (bundled && fs.existsSync(bundled)) ffmpegBin = bundled;
  else ffmpegBin = 'ffmpeg';
  return ffmpegBin;
}

// WAV mono 8 kHz -> Float32Array
function decode(file) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-i', file, '-t', '900', '-vn', '-ac', '1', '-ar', String(RATE), '-c:a', 'pcm_s16le', '-f', 'wav', '-'];
    const child = execFile(findFfmpeg(), args, { encoding: 'buffer', windowsHide: true, timeout: 30000, maxBuffer: 40 * 1024 * 1024 }, (err, out) => {
      children.delete(child);
      if (err) return reject(err);
      const at = out.indexOf('data');
      if (at < 0) return reject(new Error('bad-wav'));
      const begin = at + 8;
      const pcm = new Float32Array((out.length - begin) >> 1);
      for (let i = 0; i < pcm.length; i++) pcm[i] = out.readInt16LE(begin + i * 2) / 32768;
      resolve(pcm);
    });
    children.add(child);
  });
}

function audioOf(id) {
  return once('audio:' + id, async () => {
    const dir = path.join(workDir, 'audio');
    fs.mkdirSync(dir, { recursive: true });
    const base = id + '-' + Date.now();
    const clean = () => {
      try {
        fs.readdirSync(dir).filter((f) => f.startsWith(base)).forEach((f) => fs.unlinkSync(path.join(dir, f)));
      } catch (_) {}
    };
    let lastError = null;
    // O YouTube recusa (403) um formato ou outro de vez em quando: tenta o proximo.
    for (const format of ['139/140', '140/251', '251/bestaudio', '18']) {
      try {
        await ytDlp(['-q', '-f', format, '--max-filesize', '40M', '-o', path.join(dir, base + '.%(ext)s'), 'https://www.youtube.com/watch?v=' + id], 30000);
        const file = fs.readdirSync(dir).find((f) => f.startsWith(base) && !f.endsWith('.part'));
        if (!file) throw new Error('no-audio');
        const pcm = await decode(path.join(dir, file));
        clean();
        return pcm;
      } catch (err) {
        lastError = err;
        clean();
      }
    }
    throw lastError || new Error('no-audio');
  });
}

function align(song, video) {
  return new Promise((resolve, reject) => {
    const a = song.slice().buffer;
    const b = video.slice().buffer;
    const worker = new Worker(path.join(__dirname, 'align.js'), {
      workerData: { ytBgAlign: true, song: a, video: b },
      transferList: [a, b]
    });
    worker.once('message', (m) => (m.ok ? resolve(m.result) : reject(new Error(m.error))));
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('worker-exit')));
  });
}

async function syncByAudio(song, id, mode, forced) {
  const key = songKey(song) + '|' + id;
  const saved = store.syncs[key];
  if (saved && (!forced || saved.videoId === id)) return saved;

  const plain = splitArtists(song.artist)[0] + ' ' + cleanTitle(song.title);
  const found = await search(plain + ' topic audio', 10);
  let refs = pickReferences(found, song).filter((r) => r.id !== id);
  if (!refs.length) refs = pickReferences(await search(plain + ' lyrics', 10), song).filter((r) => r.id !== id);
  if (!refs.length) return null;

  const remember = (videoId, result) => {
    const entry = { at: Date.now(), videoId: videoId, match: result.match, segments: result.segments };
    store.syncs[songKey(song) + '|' + videoId] = entry;
    saveStore();
    return entry;
  };

  const [refAudio, videoAudio] = await Promise.all([audioOf(refs[0].id), audioOf(id)]);
  let result = await align(refAudio, videoAudio);
  if (result.match >= MIN_MATCH && result.segments.length) return remember(id, result);

  if (refs[1]) {
    result = await align(await audioOf(refs[1].id), videoAudio);
    if (result.match >= MIN_MATCH && result.segments.length) return remember(id, result);
  }

  // O audio do video nao e o desta musica. Num MV isso quer dizer video errado:
  // procura entre os outros resultados um que comprovadamente bata.
  if (!forced && (mode === 'mv' || mode === 'vis')) {
    const others = (await findCandidates(song, mode)).filter((c) => c.id !== id && c.score >= 55).slice(0, 2);
    for (const other of others) {
      try {
        const alt = await align(refAudio, await audioOf(other.id));
        if (alt.match >= 0.3 && alt.segments.length) {
          const entry = remember(other.id, alt);
          store.syncs[key] = entry; // da proxima vez ja sabe para qual trocar
          return entry;
        }
      } catch (_) {}
    }
  }
  return null;
}

function startSync(song, id, mode, forced) {
  if (!(song.duration > 0)) return Promise.resolve(null);
  return once('sync:' + songKey(song) + id + forced, () => syncByAudio(song, id, mode, forced)).catch((err) => {
    log('Sincronia por audio falhou em ' + id + ': ' + String(err.message).slice(0, 300));
    return null;
  });
}

// ---- Copia local do video: pulos saem do disco, sem esperar a rede ----
const MAX_FILE = 700 * 1024 * 1024;
const KEEP_FILES = 12;
const KEEP_BYTES = 1536 * 1024 * 1024;
const CHUNK = 4 * 1024 * 1024;
const downloads = new Set();

const videoDir = () => path.join(workDir, 'video');
const videoFile = (info) => path.join(videoDir(), info.id + '.' + info.format + '.' + info.ext);

function fetchRange(url, from, to, left) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { Range: 'bytes=' + from + '-' + to }, timeout: 15000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && left > 0) {
        res.resume();
        return fetchRange(new URL(res.headers.location, url).href, from, to, left - 1).then(resolve, reject);
      }
      if (res.statusCode !== 206) {
        res.resume();
        return reject(new Error('http-' + res.statusCode));
      }
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('aborted')));
      res.on('end', () => {
        const total = parseInt(String(res.headers['content-range'] || '').split('/')[1], 10) || 0;
        resolve({ data: Buffer.concat(parts), total: total });
      });
    });
    downloads.add(req);
    req.on('close', () => downloads.delete(req));
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function keepLocalCopy(info) {
  const file = videoFile(info);
  if (fs.existsSync(file)) return;
  once('file:' + file, async () => {
    const temp = file + '.part';
    const step = 8 * 1024 * 1024;
    fs.mkdirSync(videoDir(), { recursive: true });
    const out = await fs.promises.open(temp, 'w');
    try {
      let at = 0;
      let total = Infinity;
      while (at < total) {
        const got = await fetchRange(info.url, at, at + step - 1, 3);
        if (!got.total || got.total > MAX_FILE || !got.data.length) throw new Error('size');
        total = got.total;
        await out.write(got.data);
        at += got.data.length;
      }
      await out.close();
      fs.renameSync(temp, file);
      const old = fs.readdirSync(videoDir())
        .filter((f) => /^[\w-]{11}\.[\w-]+\.(mp4|webm)$/.test(f))
        .map((f) => { const st = fs.statSync(path.join(videoDir(), f)); return { f: path.join(videoDir(), f), t: st.mtimeMs, size: st.size }; })
        .sort((a, b) => b.t - a.t);
      let used = 0;
      old.filter((o, i) => { used += o.size; return i > 0 && (i >= KEEP_FILES || used > KEEP_BYTES); }).forEach((o) => { try { fs.unlinkSync(o.f); } catch (_) {} });
    } catch (err) {
      await out.close().catch(() => {});
      try { fs.unlinkSync(temp); } catch (_) {}
      throw err;
    }
  }).catch((err) => log('Copia local de ' + info.id + ' falhou: ' + err.message));
}

function sendLocal(file, req, res) {
  const size = fs.statSync(file).size;
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const from = m ? Number(m[1]) : 0;
  const to = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (from > to) {
    res.writeHead(416, { 'Content-Range': 'bytes */' + size });
    return res.end();
  }
  const headers = { 'Content-Type': file.endsWith('.webm') ? 'video/webm' : 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache', 'Content-Length': to - from + 1 };
  if (m) headers['Content-Range'] = 'bytes ' + from + '-' + to + '/' + size;
  res.writeHead(m ? 206 : 200, headers);
  const stream = fs.createReadStream(file, { start: from, end: to });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

function proxyVideoStream(info, clientReq, clientRes, retried) {
  const open = (targetUrl, left) => {
    const fail = (code) => {
      if (!clientRes.headersSent) clientRes.writeHead(code);
      clientRes.end();
    };
    if (left <= 0) return fail(502);

    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': '*/*',
      'Origin': 'https://www.youtube.com',
      'Referer': 'https://www.youtube.com/'
    };
    // Em pedacos: logo que a copia local fica pronta, o resto do video ja sai do disco.
    const range = /^bytes=(\d+)-(\d*)$/.exec(clientReq.headers.range || '');
    if (range) {
      const from = Number(range[1]);
      const to = from + CHUNK - 1;
      headers.Range = 'bytes=' + from + '-' + (range[2] ? Math.min(Number(range[2]), to) : to);
    }

    let upstream;
    try {
      upstream = (targetUrl.indexOf('https:') === 0 ? https : http).request(targetUrl, { method: 'GET', headers: headers });
    } catch (_) {
      return fail(400);
    }
    const abort = () => upstream.destroy();
    clientRes.on('close', abort);
    upstream.on('error', () => { try { fail(502); } catch (_) {} });
    upstream.on('response', (res) => {
      if ([301, 302, 303, 307, 308].indexOf(res.statusCode) !== -1 && res.headers.location) {
        res.resume();
        return open(new URL(res.headers.location, targetUrl).href, left - 1);
      }
      // Link vencido ou recusado: pega um novo uma vez.
      if ((res.statusCode === 403 || res.statusCode === 410) && !retried) {
        res.resume();
        return videoInfo(info.id, info.height, true).then(
          (fresh) => proxyVideoStream(fresh, clientReq, clientRes, true),
          () => fail(502)
        );
      }
      const out = {
        'Content-Type': res.headers['content-type'] || 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache'
      };
      if (res.headers['content-length']) out['Content-Length'] = res.headers['content-length'];
      if (res.headers['content-range']) out['Content-Range'] = res.headers['content-range'];
      if (!clientRes.headersSent) clientRes.writeHead(res.statusCode || 200, out);
      res.on('error', () => clientRes.end());
      res.pipe(clientRes);
    });
    upstream.end();
  };
  open(info.url, 5);
}

async function handle(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const u = new URL(req.url, 'http://127.0.0.1:' + PORT);
  const get = (name) => (u.searchParams.get(name) || '').trim();
  const json = (data) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(data));
  };
  const id = get('v');
  const mode = get('mode') || 'mv';
  const height = parseHeight(get('q'));
  const song = {
    title: get('title').slice(0, 300),
    artist: get('artist').slice(0, 300),
    duration: Math.max(0, parseFloat(get('dur')) || 0)
  };
  if (id && !VIDEO_ID.test(id)) return json({ ok: false, error: 'bad-id' });

  if (u.pathname === '/resolve') {
    if (!song.title) return json({ ok: false, error: 'no-title' });
    try {
      const list = await findCandidates(song, mode).catch((err) => {
        if (id) return [];
        throw err;
      });
      // Adianta a analise de audio; o /sync do cliente pega este mesmo trabalho.
      const first = id || (list[0] && list[0].id);
      if (first) startSync(song, first, mode, Boolean(id));
      const tries = id ? [id] : list.slice(0, 3).map((c) => c.id);
      let info = null;
      let error = 'not-found';
      // Bloqueado na regiao, removido ou com idade: passa para o proximo.
      for (const v of tries) {
        try { info = await videoInfo(v, height); break; } catch (err) { error = err.message; }
      }
      if (!info) return json({ ok: false, error: error, candidates: list });
      return json({
        ok: true,
        video: { id: info.id, title: info.title, channel: info.channel, duration: info.duration },
        candidates: list,
        streamUrl: 'http://127.0.0.1:' + PORT + '/stream?v=' + info.id
      });
    } catch (err) {
      return json({ ok: false, error: err.message });
    }
  }

  if (u.pathname === '/sync' && id) {
    const forced = get('forced') === '1';
    if (get('fresh') === '1') delete store.syncs[songKey(song) + '|' + id];
    const audio = await startSync(song, id, mode, forced);
    if (audio) return json({ ok: true, method: 'audio', videoId: audio.videoId, match: audio.match, segments: audio.segments });
    const info = await videoInfo(id, height).catch(() => null);
    if (!info) return json({ ok: false });
    const [sponsorBlock, cues] = await Promise.all([checkSponsorBlock(id), fetchSubtitlesCues(info.subUrl)]);
    return json({ ok: true, method: '', videoId: id, sponsorBlock: sponsorBlock, cues: cues, chapters: info.chapters });
  }

  if (u.pathname === '/stream' && id) {
    try {
      const info = await videoInfo(id, height);
      const file = videoFile(info);
      if (fs.existsSync(file)) return sendLocal(file, req, res);
      keepLocalCopy(info);
      return proxyVideoStream(info, req, res, false);
    } catch (_) {
      res.writeHead(404);
      return res.end();
    }
  }

  if (u.pathname === '/thumb' && id) {
    https.get('https://i.ytimg.com/vi/' + id + '/mqdefault.jpg', { timeout: 5000 }, (img) => {
      res.writeHead(img.statusCode, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=86400' });
      img.pipe(res);
    }).on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    return;
  }

  res.writeHead(404);
  res.end();
}

module.exports = function activateMain(api) {
  try {
    const paths = api && api.storage && api.storage.paths;
    const dir = paths && (paths.cache || paths.data);
    if (dir) workDir = dir;
  } catch (_) {}
  log = (msg) => { try { api.log.warn(msg); } catch (_) {} };
  loadStore();

  server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.on('error', (err) => {
    try { api.log.error('Porta ' + PORT + ' indisponivel: ' + err.message); } catch (_) {}
  });
  server.listen(PORT, '127.0.0.1');

  return () => {
    clearTimeout(saveTimer);
    waiting.length = 0;
    children.forEach((c) => { try { c.kill(); } catch (_) {} });
    downloads.forEach((d) => d.destroy());
    if (server) {
      server.close();
      if (server.closeAllConnections) server.closeAllConnections();
      server = null;
    }
  };
};
