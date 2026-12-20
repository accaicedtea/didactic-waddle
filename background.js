/**
 * StreamTube – background (Chrome/Brave service worker, Firefox event page).
 * Accumula gli eventi per tab, gestisce badge, stato e download HLS/DASH/YouTube.
 * L'elaborazione pesante (DOM + ffmpeg.wasm) gira in una pagina worker:
 * offscreen document su Chrome, tab nascosta su Firefox.
 */
'use strict';

if (typeof importScripts === 'function') {
  try { importScripts('utils/site.js'); } catch (err) { console.error('StreamTube: impostazioni non caricate', err); }
}

const IS_CHROMIUM = typeof chrome.offscreen !== 'undefined';
const WORKER_PAGE = 'offscreen.html';

const STORE_PREFIX = 'tab:';
const MAX_STREAMS = 400;
const FLUSH_MS = 700;

const buffers = new Map();
const timers = new Map();
const enabledCache = new Map();
const jobs = new Map();
const blobUrls = new Map(); // downloadId -> {url}
const tabQueues = new Map(); // tabId -> promise, serializza gli eventi sniffer
const SEASON_KEY = 'seasonJob';
let jobSeq = 0;
let seasonJob = null;
let seasonPickTimer = null;
let seasonWaitTimer = null;
let seasonNavTimer = null;
let workerTabId = null;
let workerCloseTimer = null;
let creatingOffscreen = null;

const keyFor = (tabId) => STORE_PREFIX + tabId;
const safe = (p) => { if (p && typeof p.catch === 'function') p.catch(() => {}); };
const storeGet = (key) => new Promise((res) => chrome.storage.local.get([key], (o) => res(o[key])));
const storeSet = (obj) => new Promise((res) => chrome.storage.local.set(obj, () => res()));
const storeRemove = (key) => new Promise((res) => chrome.storage.local.remove(key, () => res()));
const sendMsg = (msg) => { try { safe(chrome.runtime.sendMessage(msg)); } catch (_) {} };

const HISTORY_KEY = 'downloadsHistory';
let historyCache = null;

async function getHistory() {
  if (!historyCache) {
    const stored = await storeGet(HISTORY_KEY);
    historyCache = Array.isArray(stored) ? stored : [];
  }
  return historyCache;
}

async function addHistory(entry) {
  const list = await getHistory();
  const item = Object.assign({ id: 'h' + Date.now().toString(36) + (++jobSeq), at: Date.now() }, entry);
  const key = item.downloadId != null ? 'd' + item.downloadId : 'u' + (item.url || '');
  const rest = list.filter((old) => (old.downloadId != null ? 'd' + old.downloadId : 'u' + (old.url || '')) !== key);
  historyCache = [item].concat(rest).slice(0, 30);
  await storeSet({ [HISTORY_KEY]: historyCache });
}

/* ------------------------------------------------------------------ */
/* sniffer state                                                       */
/* ------------------------------------------------------------------ */

function updateBadge(tabId, count) {
  if (tabId == null || tabId < 0) return;
  safe(chrome.action.setBadgeBackgroundColor({ tabId, color: '#a8610c' }));
  safe(chrome.action.setBadgeText({ tabId, text: count ? String(count) : '' }));
}

function merge(map, rec) {
  const k = rec.kind + '|' + rec.url;
  const prev = map.get(k);
  if (prev) {
    prev.hits = (prev.hits || 1) + 1;
    prev.status = rec.status != null ? rec.status : prev.status;
    prev.contentType = rec.contentType || prev.contentType;
    prev.bytes = rec.bytes != null ? rec.bytes : prev.bytes;
    prev.mime = rec.mime || prev.mime;
    prev.note = rec.note || prev.note;
    prev.label = rec.label || prev.label;
    prev.headers = rec.headers || prev.headers;
    prev.mediaId = rec.mediaId || prev.mediaId;
    prev.ytRole = rec.ytRole || prev.ytRole;
    prev.bitrate = rec.bitrate || prev.bitrate;
    prev.ts = rec.ts || Date.now();
    return;
  }
  map.set(k, Object.assign({ hits: 1 }, rec));
  if (map.size > MAX_STREAMS) {
    let victim = null;
    let oldest = Infinity;
    for (const [key, value] of map) {
      if (value.kind === 'manifest') continue;
      if (value.ts < oldest) { oldest = value.ts; victim = key; }
    }
    if (victim) map.delete(victim);
    else map.delete(map.keys().next().value);
  }
}

async function loadBuffer(tabId, pageUrl) {
  let map = buffers.get(tabId);
  if (map) {
    if (map.pageUrl && pageUrl && map.pageUrl !== pageUrl) map.clear();
    if (pageUrl) map.pageUrl = pageUrl;
    return map;
  }
  map = new Map();
  const stored = await storeGet(keyFor(tabId));
  const storedPage = stored && stored.pageUrl;
  if (stored && Array.isArray(stored.streams) && (!pageUrl || !storedPage || storedPage === pageUrl)) {
    for (const rec of stored.streams) if (rec && rec.url) map.set(rec.kind + '|' + rec.url, rec);
  }
  map.pageUrl = pageUrl || storedPage || '';
  buffers.set(tabId, map);
  return map;
}

async function flushTab(tabId) {
  const map = buffers.get(tabId);
  if (!map) return;
  const streams = Array.from(map.values()).sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, MAX_STREAMS);
  await storeSet({ [keyFor(tabId)]: { streams, pageUrl: map.pageUrl || '', updatedAt: Date.now() } });
  updateBadge(tabId, streams.length);
}

function scheduleFlush(tabId) {
  if (timers.has(tabId)) return;
  const timer = setTimeout(() => {
    timers.delete(tabId);
    withTabLock(tabId, () => flushTab(tabId)).catch(() => {});
  }, FLUSH_MS);
  timers.set(tabId, timer);
}

function withTabLock(tabId, task) {
  const prev = tabQueues.get(tabId) || Promise.resolve();
  const run = prev.then(task, task);
  tabQueues.set(tabId, run.catch(() => {}));
  return run;
}

async function clearTab(tabId) {
  buffers.delete(tabId);
  enabledCache.delete(tabId);
  if (timers.has(tabId)) { clearTimeout(timers.get(tabId)); timers.delete(tabId); }
  await storeRemove(keyFor(tabId));
  buffers.delete(tabId);
  updateBadge(tabId, 0);
}

async function getEnabled(tabId) {
  if (enabledCache.has(tabId)) return enabledCache.get(tabId);
  const stored = await storeGet('enabled:' + tabId);
  const enabled = stored !== false;
  enabledCache.set(tabId, enabled);
  return enabled;
}

async function tabState(tabId) {
  const map = buffers.get(tabId);
  let streams;
  if (map) {
    streams = Array.from(map.values()).sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, MAX_STREAMS);
  } else {
    const stored = await storeGet(keyFor(tabId));
    streams = stored && Array.isArray(stored.streams) ? stored.streams : [];
  }
  pruneJobs();
  const tabJobs = Array.from(jobs.values())
    .filter((job) => job.tabId === tabId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(snapshotJob);
  // Download in corso di qualsiasi scheda: restano visibili anche cambiando tab.
  const now = Date.now();
  const downloads = Array.from(jobs.values())
    .filter((job) => job.status === 'working' || job.status === 'downloading' ||
      ((job.status === 'done' || job.status === 'error') && now - (job.finishedAt || 0) < 15000))
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(snapshotJob);
  return {
    ok: true,
    version: chrome.runtime.getManifest().version,
    enabled: await getEnabled(tabId),
    streams,
    jobs: tabJobs,
    downloads,
    history: await getHistory(),
    season: await getSeason()
  };
}

/* ------------------------------------------------------------------ */
/* tabs / worker helpers                                               */
/* ------------------------------------------------------------------ */

function tabsGet(id) {
  return new Promise((resolve, reject) => {
    chrome.tabs.get(id, (tab) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message)); else resolve(tab);
    });
  });
}

function tabsQuery(query) {
  return new Promise((resolve) => chrome.tabs.query(query, (tabs) => resolve(tabs || [])));
}

function tabsCreate(options) {
  return new Promise((resolve, reject) => {
    chrome.tabs.create(options, (tab) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message)); else resolve(tab);
    });
  });
}

function tabsRemove(id) {
  return new Promise((resolve) => chrome.tabs.remove(id, () => resolve()));
}

function tabsUpdate(id, props) {
  return new Promise((resolve, reject) => {
    chrome.tabs.update(id, props, (tab) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message)); else resolve(tab);
    });
  });
}

function pingWorker() {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ target: 'worker', type: 'PING' }, (res) => {
        void chrome.runtime.lastError;
        resolve(!!(res && res.ok && res.worker));
      });
    } catch (_) {
      resolve(false);
    }
  });
}

function sendWorkerMessage(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        void chrome.runtime.lastError;
        resolve(!!(res && res.ok));
      });
    } catch (_) {
      resolve(false);
    }
  });
}

async function ensureOffscreen() {
  if (!chrome.offscreen) throw new Error('API offscreen non disponibile');
  const url = chrome.runtime.getURL(WORKER_PAGE);
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
    if (contexts && contexts.length) return;
  }
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: WORKER_PAGE,
      reasons: ['BLOBS', 'DOM_PARSER', 'WORKERS'],
      justification: 'Scaricare, unire con ffmpeg e salvare stream HLS/DASH'
    }).catch((err) => {
      const text = String(err && err.message || err);
      if (!/single offscreen|already exists/i.test(text)) throw err;
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

async function ensureWorkerTab() {
  const url = chrome.runtime.getURL(WORKER_PAGE);
  if (workerTabId != null) {
    try {
      await tabsGet(workerTabId);
      if (await pingWorker()) return;
    } catch (_) {}
    workerTabId = null;
  }
  const tabs = await tabsQuery({});
  const existing = tabs.find((tab) => tab.url === url);
  if (existing && existing.id != null) {
    workerTabId = existing.id;
  } else {
    const tab = await tabsCreate({ url, active: false });
    workerTabId = tab.id;
  }
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const tab = await tabsGet(workerTabId);
      if (tab && tab.status === 'complete') break;
    } catch (_) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  for (let i = 0; i < 20; i++) {
    if (await pingWorker()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('Pagina di elaborazione non pronta');
}

async function ensureWorker() {
  if (IS_CHROMIUM) return ensureOffscreen();
  return ensureWorkerTab();
}

async function sendToWorker(msg) {
  await ensureWorker();
  if (await sendWorkerMessage(msg)) return;
  if (!IS_CHROMIUM) {
    workerTabId = null;
    await ensureWorker();
    if (await sendWorkerMessage(msg)) return;
  }
  throw new Error('Pagina di elaborazione non raggiungibile');
}

function scheduleWorkerClose() {
  if (IS_CHROMIUM || workerTabId == null) return;
  if (workerCloseTimer) clearTimeout(workerCloseTimer);
  workerCloseTimer = setTimeout(async () => {
    workerCloseTimer = null;
    const busy = Array.from(jobs.values()).some((job) => job.status === 'working' || job.status === 'downloading');
    if (busy || blobUrls.size) return;
    const id = workerTabId;
    workerTabId = null;
    try { await tabsRemove(id); } catch (_) {}
  }, 15000);
}

/* ------------------------------------------------------------------ */
/* downloads                                                           */
/* ------------------------------------------------------------------ */

const EXT_ALIASES = {
  mp4: 'mp4', m4v: 'mp4', webm: 'webm', mkv: 'mkv', mov: 'mov',
  mp3: 'mp3', m4a: 'm4a', m4b: 'm4a', aac: 'aac', flac: 'flac',
  ogg: 'ogg', opus: 'opus', wav: 'wav', ts: 'ts', m4s: 'm4s', m4f: 'm4f'
};

function extForItem(item) {
  const found = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(item.url || '');
  if (found && EXT_ALIASES[found[1].toLowerCase()]) return EXT_ALIASES[found[1].toLowerCase()];
  const mime = String(item.mime || item.contentType || '').toLowerCase();
  if (/^audio\//.test(mime)) {
    if (/webm/.test(mime)) return 'weba';
    if (/mpeg/.test(mime)) return 'mp3';
    return 'm4a';
  }
  if (/webm/.test(mime)) return 'webm';
  if (/mp4/.test(mime)) return 'mp4';
  if (/mp2t/.test(mime)) return 'ts';
  return 'bin';
}

function outputContainer(videoExt, audioExt) {
  const webm = (ext) => ext === 'webm' || ext === 'weba';
  if (webm(videoExt) && webm(audioExt)) return 'webm';
  if (webm(videoExt) || webm(audioExt)) return 'mkv';
  return 'mp4';
}

function sanitizeFilename(name, fallback) {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120);
  return cleaned || fallback || 'download';
}

function filenameFor(url, title, ext) {
  const wanted = String(ext || 'bin').toLowerCase();
  let base = '';
  try {
    const last = decodeURIComponent((new URL(url).pathname.split('/').pop() || '').trim());
    if (last && /\.[a-z0-9]{2,5}$/i.test(last)) base = sanitizeFilename(last);
  } catch (_) {}
  if (!base) base = sanitizeFilename(title, 'video');
  const found = /\.([a-z0-9]{2,5})$/i.exec(base);
  if (found) {
    if (found[1].toLowerCase() === wanted) return base;
    base = base.replace(/\.[a-z0-9]{2,5}$/i, '');
  }
  return sanitizeFilename(base, 'video') + '.' + wanted;
}

function downloadsDownload(options) {
  return new Promise((resolve, reject) => {
    try {
      chrome.downloads.download(options, (id) => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message)); else resolve(id);
      });
    } catch (err) { reject(err); }
  });
}

function snapshotJob(job) {
  return {
    id: job.id,
    tabId: job.tabId,
    url: job.url,
    label: job.label,
    title: job.title || '',
    status: job.status,
    phase: job.phase,
    message: job.message,
    progress: job.progress,
    done: job.done,
    total: job.total,
    bytes: job.bytes,
    totalBytes: job.totalBytes,
    error: job.error,
    createdAt: job.createdAt
  };
}

function failJob(job, err) {
  const already = job.status === 'error';
  job.status = 'error';
  job.error = String(err && err.message || err);
  job.finishedAt = Date.now();
  if (!already) {
    addHistory({
      title: job.title || job.label || hostOfUrl(job.url),
      url: job.url || '',
      filename: job.filename || '',
      status: 'error',
      error: job.error,
      downloadId: job.downloadId != null ? job.downloadId : null
    }).catch(() => {});
  }
  if (job.seasonJobId) seasonDownloadFailed(job);
  scheduleWorkerClose();
}

function hostOfUrl(url) {
  try { return new URL(url).hostname; } catch (_) { return String(url || '').slice(0, 40); }
}

async function cancelJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return { ok: false, error: 'Download non trovato' };
  if (job.status !== 'working' && job.status !== 'downloading') return { ok: true };
  if (job.downloadId != null) {
    try { chrome.downloads.cancel(job.downloadId, () => void chrome.runtime.lastError); } catch (_) {}
  }
  try { await sendToWorker({ target: 'worker', type: 'CANCEL', jobId }); } catch (_) {}
  failJob(job, new Error('Annullato'));
  return { ok: true };
}

function findJobByDownload(downloadId) {
  for (const job of jobs.values()) if (job.downloadId === downloadId) return job;
  return null;
}

function pruneJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if ((job.status === 'done' || job.status === 'error') && now - (job.finishedAt || job.createdAt) > 10 * 60 * 1000) {
      jobs.delete(id);
    }
  }
  if (jobs.size > 40) {
    const finished = Array.from(jobs.values())
      .filter((job) => job.status === 'done' || job.status === 'error')
      .sort((a, b) => a.createdAt - b.createdAt);
    while (jobs.size > 40 && finished.length) jobs.delete(finished.shift().id);
  }
}

function revokeBlob(url) {
  sendMsg({ target: 'worker', type: 'REVOKE', url });
}

function downloadPrefs() {
  return new Promise((resolve) => {
    if (typeof StreamTubeSite === 'undefined') {
      resolve({ downloadSubfolder: '', askSaveAs: false });
      return;
    }
    StreamTubeSite.get((settings) => resolve({
      downloadSubfolder: settings.downloadSubfolder || '',
      askSaveAs: !!settings.askSaveAs
    }));
  });
}

function withFolder(filename, folder) {
  if (!folder) return filename;
  return folder + '/' + filename;
}

async function saveBlob(job, url, filename) {
  try {
    job.status = 'downloading';
    job.phase = 'salvataggio';
    job.done = job.total;
    const prefs = await downloadPrefs();
    const folder = [prefs.downloadSubfolder, job.downloadFolder].filter(Boolean).join('/');
    const downloadId = await downloadsDownload({
      url,
      filename: withFolder(filename || 'video.mp4', folder),
      conflictAction: 'uniquify',
      saveAs: prefs.askSaveAs
    });
    job.downloadId = downloadId;
    job.updatedAt = Date.now();
    blobUrls.set(downloadId, { url });
    if (job.seasonJobId) seasonDownloadStarted(job).catch(() => {});
  } catch (err) {
    revokeBlob(url);
    failJob(job, err);
  }
}

async function saveDirect(job, url, filename) {
  try {
    job.status = 'downloading';
    job.phase = 'salvataggio';
    const prefs = await downloadPrefs();
    const folder = [prefs.downloadSubfolder, job.downloadFolder].filter(Boolean).join('/');
    const downloadId = await downloadsDownload({
      url,
      filename: withFolder(filename || 'download', folder),
      conflictAction: 'uniquify',
      saveAs: prefs.askSaveAs
    });
    job.downloadId = downloadId;
    job.updatedAt = Date.now();
    if (job.seasonJobId) seasonDownloadStarted(job).catch(() => {});
  } catch (err) {
    failJob(job, err);
  }
}

async function startDownload(tabId, item) {
  pruneJobs();
  const job = {
    id: 'j' + Date.now().toString(36) + (++jobSeq),
    tabId,
    url: item.url,
    label: item.label || '',
    title: item.title || '',
    status: 'working',
    phase: 'preparazione',
    done: 0,
    total: 0,
    bytes: 0,
    seasonJobId: item.seasonJobId || null,
    downloadFolder: item.downloadFolder || '',
    episodeNumber: item.episodeNumber || 0,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  jobs.set(job.id, job);

  if (item.kind === 'manifest') {
    try {
      if (item.manifestAudio && item.manifestAudio.url) {
        await sendToWorker({
          target: 'worker',
          type: 'MERGE_MANIFESTS',
          jobId: job.id,
          payload: {
            title: item.title || item.label || '',
            video: { url: item.url, headers: item.headers || {} },
            audio: { url: item.manifestAudio.url, headers: item.manifestAudio.headers || {} }
          }
        });
      } else {
        await sendToWorker({
          target: 'worker',
          type: 'ASSEMBLE',
          jobId: job.id,
          payload: { url: item.url, headers: item.headers || {}, title: item.title || item.label || '' }
        });
      }
    } catch (err) {
      failJob(job, err);
    }
    return job;
  }

  if (item.audio && item.audio.url) {
    const videoExt = extForItem(item);
    const audioExt = extForItem({ url: item.audio.url, mime: item.audio.mime });
    const outputExt = outputContainer(videoExt, audioExt);
    try {
      await sendToWorker({
        target: 'worker',
        type: 'MERGE',
        jobId: job.id,
        payload: {
          title: item.title || item.label || '',
          outputExt,
          media: [
            { url: item.url, headers: item.headers || {}, ext: videoExt, label: 'video' },
            { url: item.audio.url, headers: item.audio.headers || {}, ext: audioExt, label: 'audio' }
          ]
        }
      });
    } catch (err) {
      failJob(job, err);
    }
    return job;
  }

  const ext = extForItem(item);
  const filename = item.seasonJobId
    ? sanitizeFilename(item.title || 'video', 'video') + '.' + ext
    : filenameFor(item.url, item.title || item.label || '', ext);
  await saveDirect(job, item.url, filename);
  return job;
}

/* ------------------------------------------------------------------ */
/* serie TV / stagione                                                 */
/* ------------------------------------------------------------------ */

function pad2(value) {
  return String(Math.max(0, Number(value) || 0)).padStart(2, '0');
}

function seasonFolder(value) {
  if (typeof StreamTubeSite !== 'undefined' && StreamTubeSite.normalizeSubfolder) {
    return StreamTubeSite.normalizeSubfolder(value);
  }
  return String(value || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function seasonRole(url) {
  try {
    const params = new URL(url).searchParams;
    for (const key of ['type', 'mime', 'format', 'media']) {
      const value = String(params.get(key) || '').toLowerCase();
      if (value.includes('audio')) return 'audio';
      if (value.includes('video')) return 'video';
    }
  } catch (_) {}
  return '';
}

async function getSeason() {
  if (!seasonJob) seasonJob = (await storeGet(SEASON_KEY)) || null;
  return seasonJob;
}

async function saveSeason() {
  if (!seasonJob) return;
  seasonJob.updatedAt = Date.now();
  await storeSet({ [SEASON_KEY]: seasonJob });
}

function seasonUpsert(job, episode) {
  if (!job || !episode) return;
  const index = job.episodes.findIndex((item) => item.url === episode.url);
  if (index >= 0) Object.assign(job.episodes[index], episode);
  else job.episodes.push(episode);
}

function sendToTab(tabId, message) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, message, (reply) => {
        void chrome.runtime.lastError;
        resolve(reply || null);
      });
    } catch (_) {
      resolve(null);
    }
  });
}

function sendToFrame(tabId, frameId, message) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, message, { frameId }, (reply) => {
        void chrome.runtime.lastError;
        resolve(reply || null);
      });
    } catch (_) {
      resolve(null);
    }
  });
}

function framesFor(tabId) {
  return new Promise((resolve) => {
    try {
      if (!chrome.webNavigation || !chrome.webNavigation.getAllFrames) return resolve([]);
      chrome.webNavigation.getAllFrames({ tabId }, (frames) => {
        void chrome.runtime.lastError;
        resolve(Array.isArray(frames) ? frames : []);
      });
    } catch (_) {
      resolve([]);
    }
  });
}

function frameHost(url) {
  try { return new URL(url).host || url; } catch (_) { return String(url || '').slice(0, 40); }
}

// Il pulsante può stare in un iframe del player: chiedi a ogni frame, uno per uno.
async function seasonNextMeta(tabId, meta) {
  const frames = (await framesFor(tabId)).filter((frame) => frame.frameId !== 0);
  meta.frames = frames.length;
  if (meta.next) return meta;
  if (frames.length) {
    const list = [];
    for (const frame of frames) {
      const reply = await sendToFrame(tabId, frame.frameId, { type: 'FRAME_INFO' });
      const info = reply && reply.ok ? reply : null;
      list.push({ host: frameHost(frame.url), script: !!info, next: !!(info && info.hasNext) });
      if (info && info.next) {
        meta.next = info.next;
        break;
      }
    }
    meta.frameList = list;
    return meta;
  }
  // Senza webNavigation: chiedi a tutti i frame, risponde chi lo ha.
  const reply = await sendToTab(tabId, { type: 'HAS_NEXT' });
  if (reply && reply.ok && reply.next) meta.next = reply.next;
  return meta;
}

async function seasonReadMeta(tabId) {
  for (let i = 0; i < 12; i++) {
    const reply = await sendToTab(tabId, { type: 'GET_PAGE_META' });
    if (reply && reply.ok && reply.meta) return seasonNextMeta(tabId, reply.meta);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return null;
}

async function startSeason(meta, folder) {
  const current = await getSeason();
  if (current && (current.status === 'starting' || current.status === 'running')) {
    return { ok: false, error: 'Una stagione è già in download' };
  }
  if (!meta || !meta.url) return { ok: false, error: 'Pagina non riconosciuta' };

  const series = seasonFolder(folder) || seasonFolder(meta.series) || 'Serie TV';
  const seasonNumber = Number(meta.season) || 1;
  const episodeNumber = Number(meta.episode) || 1;
  seasonJob = {
    id: 's' + Date.now().toString(36),
    status: 'starting',
    phase: 'opening',
    series,
    folderBase: series,
    season: seasonNumber,
    startUrl: meta.url,
    initialMeta: meta,
    tabId: null,
    currentMeta: null,
    currentEpisode: episodeNumber,
    currentDownloadJobId: null,
    currentDownloadId: null,
    episodes: [{
      number: episodeNumber,
      title: meta.episodeTitle || '',
      url: meta.url,
      status: 'queued'
    }],
    visited: [meta.url],
    error: null,
    message: 'Apertura episodio…',
    createdAt: Date.now()
  };
  await saveSeason();

  try {
    const tab = await tabsCreate({ url: meta.url, active: false });
    seasonJob.tabId = tab.id;
    seasonJob.status = 'running';
    seasonJob.phase = 'loading';
    await saveSeason();
    tabsGet(tab.id).then((loaded) => {
      if (loaded && loaded.status === 'complete' && seasonJob && seasonJob.tabId === tab.id && seasonJob.phase === 'loading') {
        setTimeout(() => seasonOnTabComplete(tab.id), 300);
      }
    }).catch(() => {});
    return { ok: true, season: seasonJob };
  } catch (err) {
    seasonJob.status = 'error';
    seasonJob.phase = 'error';
    seasonJob.error = String(err && err.message || err);
    await saveSeason();
    return { ok: false, error: seasonJob.error };
  }
}

async function seasonOnTabComplete(tabId) {
  const job = await getSeason();
  if (!job || job.status !== 'running' || job.tabId !== tabId) return;
  if (job.phase !== 'loading') return;
  job.phase = 'preparing';
  await saveSeason();

  sendToTab(tabId, { type: 'PREPARE_EPISODE' });
  setTimeout(() => sendToTab(tabId, { type: 'PREPARE_EPISODE' }), 2500);

  let meta = await seasonReadMeta(tabId);
  if (!meta && job.episodes.length <= 1 && job.initialMeta) meta = job.initialMeta;
  if (!meta) {
    job.status = 'error';
    job.phase = 'error';
    job.error = 'Impossibile leggere la pagina dell\'episodio';
    await saveSeason();
    return;
  }

  job.currentMeta = meta;
  const seasonNumber = Number(meta.season) || job.season || 1;
  const existing = job.episodes.find((episode) => episode.url === meta.url);
  const episodeNumber = Number(meta.episode) || (existing ? existing.number : job.episodes.length + 1);
  job.season = seasonNumber;
  job.currentEpisode = episodeNumber;
  seasonUpsert(job, {
    number: episodeNumber,
    title: meta.episodeTitle || '',
    url: meta.url,
    status: 'queued',
    error: null
  });
  job.phase = 'stream';
  job.message = 'In attesa dello stream…';
  await saveSeason();

  if (seasonWaitTimer) clearTimeout(seasonWaitTimer);
  seasonWaitTimer = setTimeout(() => seasonNoStream(job.id), 75000);
  seasonTryStart();
}

function seasonOnCandidate(tabId) {
  getSeason().then((job) => {
    if (!job || job.status !== 'running' || job.tabId !== tabId) return;
    if (job.phase !== 'stream' && job.phase !== 'preparing') return;
    if (seasonPickTimer) return;
    seasonPickTimer = setTimeout(() => {
      seasonPickTimer = null;
      seasonTryStart();
    }, 2500);
  }).catch(() => {});
}

async function seasonRecords(tabId) {
  const map = buffers.get(tabId);
  if (map) return Array.from(map.values());
  const stored = await storeGet(keyFor(tabId));
  return stored && Array.isArray(stored.streams) ? stored.streams : [];
}

async function seasonTryStart() {
  const job = await getSeason();
  if (!job || job.status !== 'running' || job.phase !== 'stream' || job.tabId == null) return;
  job.phase = 'picking';
  await saveSeason();

  const records = await seasonRecords(job.tabId);
  if (job.status !== 'running') return;
  const manifests = records.filter((record) => record.kind === 'manifest' && /^https?:/i.test(record.url));
  const files = records.filter((record) => record.kind === 'file' && /^https?:/i.test(record.url));
  let chosen = null;
  let audio = null;
  if (manifests.length) {
    const video = manifests.find((record) => /video/i.test(seasonRole(record.url)));
    const audios = manifests.filter((record) => /audio/i.test(seasonRole(record.url)));
    if (video) {
      chosen = video;
      audio = audios[0] || null;
    } else {
      chosen = manifests.slice().sort((a, b) => (a.ts || 0) - (b.ts || 0))[0];
    }
  } else if (files.length) {
    chosen = files[0];
  }

  if (!chosen) {
    job.phase = 'stream';
    await saveSeason();
    return;
  }

  job.phase = 'downloading';
  const meta = job.currentMeta || {};
  const seasonNumber = Number(meta.season) || job.season || 1;
  const episodeNumber = Number(meta.episode) || job.currentEpisode || 1;
  const title = 'Episodio ' + pad2(episodeNumber) + (meta.episodeTitle ? ' - ' + meta.episodeTitle : '');
  const folder = [job.folderBase, 'Stagione ' + pad2(seasonNumber)].filter(Boolean).join('/');
  const item = {
    url: chosen.url,
    kind: chosen.kind,
    contentType: chosen.contentType,
    mime: chosen.mime,
    headers: chosen.headers || {},
    label: chosen.label || '',
    title,
    manifestAudio: audio ? { url: audio.url, headers: audio.headers || {} } : null,
    downloadFolder: seasonFolder(folder),
    seasonJobId: job.id,
    episodeNumber
  };
  job.currentEpisode = episodeNumber;
  job.message = 'Download episodio ' + pad2(episodeNumber) + '…';
  seasonUpsert(job, {
    number: episodeNumber,
    title: meta.episodeTitle || '',
    url: meta.url,
    status: 'downloading',
    error: null
  });
  await saveSeason();
  if (seasonWaitTimer) { clearTimeout(seasonWaitTimer); seasonWaitTimer = null; }

  const downloadJob = await startDownload(job.tabId, item);
  job.currentDownloadJobId = downloadJob.id;
  await saveSeason();
}

// Dopo un cambio pagina il nuovo player può metterci un attimo a creare il pulsante.
async function seasonWaitNext(job) {
  for (let i = 0; i < 5; i++) {
    const meta = await seasonReadMeta(job.tabId);
    if (meta) {
      job.currentMeta = meta;
      if (meta.next) return meta.next;
    }
    if (i < 4) await new Promise((resolve) => setTimeout(resolve, 1200));
  }
  return null;
}

// Se il pulsante è in un iframe non raggiungibile, usa lo stesso segnale del suo click.
async function seasonTryMessage(job) {
  if (job.messageTriedFor === job.currentEpisode) return false;
  job.messageTriedFor = job.currentEpisode;
  const reply = await sendToTab(job.tabId, { type: 'ADVANCE_MESSAGE' });
  if (!reply || !reply.ok) return false;
  job.phase = 'loading';
  job.message = 'Apertura episodio successivo…';
  buffers.delete(job.tabId);
  timers.delete(job.tabId);
  await storeRemove(keyFor(job.tabId));
  await saveSeason();
  if (seasonNavTimer) clearTimeout(seasonNavTimer);
  seasonNavTimer = setTimeout(() => seasonNavigationFailed(job.id), 15000);
  return true;
}

async function seasonAdvance(job) {
  if (!job || job.status !== 'running') return;
  const next = await seasonWaitNext(job);
  if (!next) {
    if (await seasonTryMessage(job)) return;
    return seasonFinish(job);
  }

  if (next.href) {
    if (job.visited.includes(next.href)) return seasonFinish(job);
    job.visited.push(next.href);
    job.phase = 'loading';
    job.currentMeta = null;
    job.message = 'Apertura episodio successivo…';
    await saveSeason();
    try {
      await tabsUpdate(job.tabId, { url: next.href });
    } catch (err) {
      job.status = 'error';
      job.phase = 'error';
      job.error = String(err && err.message || err);
      await saveSeason();
    }
    return;
  }

  if (next.click) {
    job.phase = 'loading';
    job.message = 'Apertura episodio successivo…';
    await saveSeason();
    // Via i manifest del vecchio episodio prima del click: nessuna gara col nuovo player.
    buffers.delete(job.tabId);
    timers.delete(job.tabId);
    await storeRemove(keyFor(job.tabId));
    if (seasonNavTimer) clearTimeout(seasonNavTimer);
    seasonNavTimer = setTimeout(() => seasonNavigationFailed(job.id), 20000);
    const result = await sendToTab(job.tabId, { type: 'CLICK_NEXT' });
    if (!result || !result.ok) {
      if (await seasonTryMessage(job)) return;
      const freshMeta = await seasonReadMeta(job.tabId);
      if (freshMeta && freshMeta.next && freshMeta.next.href && !job.visited.includes(freshMeta.next.href)) {
        job.visited.push(freshMeta.next.href);
        job.currentMeta = freshMeta;
        try { await tabsUpdate(job.tabId, { url: freshMeta.next.href }); return; } catch (_) {}
      }
      return seasonFinish(job);
    }
    return;
  }

  return seasonFinish(job);
}

// Se dopo il click l'URL non cambia (SPA muta o click perso), non restare appeso.
async function seasonNavigationFailed(seasonId) {
  seasonNavTimer = null;
  const job = await getSeason();
  if (!job || job.id !== seasonId || job.status !== 'running' || job.phase !== 'loading') return;
  const reply = await sendToTab(job.tabId, { type: 'GET_PAGE_META' });
  const meta = reply && reply.ok ? reply.meta : null;
  const last = job.episodes[job.episodes.length - 1];
  const moved = meta && last && (
    (meta.url && meta.url !== last.url) ||
    (meta.episode && last.number && meta.episode !== last.number) ||
    (meta.episodeTitle && last.title && meta.episodeTitle !== last.title)
  );
  if (moved) return seasonOnTabComplete(job.tabId);
  return seasonFinish(job);
}

async function seasonFinish(job) {
  if (!job) return;
  if (seasonNavTimer) { clearTimeout(seasonNavTimer); seasonNavTimer = null; }
  job.status = 'done';
  job.phase = 'done';
  job.message = 'Stagione completata';
  job.finishedAt = Date.now();
  await saveSeason();
  if (job.tabId != null) {
    const id = job.tabId;
    job.tabId = null;
    await saveSeason();
    try { await tabsRemove(id); } catch (_) {}
  }
}

async function seasonNoStream(seasonId) {
  const job = await getSeason();
  if (!job || job.id !== seasonId || job.status !== 'running' || job.phase !== 'stream') return;
  const episodeNumber = job.currentEpisode || 0;
  const entry = job.episodes.find((episode) => episode.number === episodeNumber);
  if (entry) {
    entry.status = 'error';
    entry.error = 'Stream non rilevato';
  }
  job.phase = 'advancing';
  job.message = 'Stream non rilevato: passo al prossimo episodio';
  await saveSeason();
  await seasonAdvance(job);
}

async function seasonDownloadStarted(job) {
  const season = await getSeason();
  if (!season || season.id !== job.seasonJobId) return;
  if (season.phase !== 'downloading') return;
  season.currentDownloadJobId = job.id;
  season.currentDownloadId = job.downloadId != null ? job.downloadId : null;
  await saveSeason();
}

async function seasonDownloadFinished(job, success) {
  if (!job || job.seasonHandled) return;
  job.seasonHandled = true;
  const season = await getSeason();
  if (!season || season.id !== job.seasonJobId || season.status !== 'running') return;
  if (season.phase === 'advancing') return;
  season.phase = 'advancing';
  const episodeNumber = job.episodeNumber || season.currentEpisode || 0;
  const entry = season.episodes.find((episode) => episode.number === episodeNumber);
  if (entry) {
    entry.status = success ? 'done' : 'error';
    if (!success) entry.error = job.error || 'Download non riuscito';
  }
  season.currentDownloadJobId = null;
  season.currentDownloadId = null;
  season.message = success ? 'Episodio completato' : 'Episodio non riuscito';
  await saveSeason();
  await seasonAdvance(season);
}

function seasonDownloadFailed(job) {
  if (!job || !job.seasonJobId) return;
  seasonDownloadFinished(job, false).catch(() => {});
}

async function stopSeason() {
  const job = await getSeason();
  if (!job) return;
  if (job.status === 'running' || job.status === 'starting') {
    job.status = 'stopped';
    job.phase = 'stopped';
    job.message = 'Download stagione fermato';
    job.finishedAt = Date.now();
    await saveSeason();
  }
  if (seasonWaitTimer) { clearTimeout(seasonWaitTimer); seasonWaitTimer = null; }
  if (seasonPickTimer) { clearTimeout(seasonPickTimer); seasonPickTimer = null; }
  if (seasonNavTimer) { clearTimeout(seasonNavTimer); seasonNavTimer = null; }
  if (job.tabId != null) {
    const id = job.tabId;
    job.tabId = null;
    await saveSeason();
    try { await tabsRemove(id); } catch (_) {}
  }
  if (job.currentDownloadId != null) {
    try { chrome.downloads.cancel(job.currentDownloadId, () => void chrome.runtime.lastError); } catch (_) {}
  }
}

async function clearSeason() {
  const job = await getSeason();
  if (job && (job.status === 'running' || job.status === 'starting')) await stopSeason();
  seasonJob = null;
  await storeRemove(SEASON_KEY);
}

/* ------------------------------------------------------------------ */
/* events                                                              */
/* ------------------------------------------------------------------ */

function openSiteTab(url) {
  if (!url) return;
  try { tabsCreate({ url }).catch(() => {}); } catch (_) {}
}

chrome.runtime.onInstalled.addListener((details) => {
  if (!details || details.reason !== 'install') return;
  if (typeof StreamTubeSite === 'undefined') return;
  StreamTubeSite.get((settings) => openSiteTab(settings.siteUrl));
});

chrome.runtime.onStartup.addListener(() => {
  if (typeof StreamTubeSite === 'undefined') return;
  StreamTubeSite.get((settings) => {
    if (settings.openOnStartup) openSiteTab(settings.siteUrl);
  });
});

chrome.runtime.onStartup.addListener(() => {
  getSeason().then((job) => {
    if (job && (job.status === 'running' || job.status === 'starting')) {
      job.status = 'stopped';
      job.phase = 'stopped';
      job.tabId = null;
      job.error = 'Interrotto dal riavvio del browser';
      job.finishedAt = Date.now();
      saveSeason().catch(() => {});
    }
  }).catch(() => {});
});

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta || delta.id == null) return;
  const job = findJobByDownload(delta.id);
  if (job) {
    if (delta.bytesReceived && delta.bytesReceived.current != null) job.bytes = delta.bytesReceived.current;
    if (delta.totalBytes && delta.totalBytes.current != null) job.totalBytes = delta.totalBytes.current;
    if (delta.state) {
      const state = delta.state.current;
      if (state === 'complete' || state === 'interrupted') {
        job.status = state === 'complete' ? 'done' : 'error';
        if (state === 'interrupted' && !job.error) job.error = 'Download interrotto dal browser';
        job.finishedAt = Date.now();
        job.updatedAt = Date.now();
        chrome.downloads.search({ id: delta.id }, (items) => {
          const item = items && items[0];
          if (item && item.filename) job.filename = item.filename;
          addHistory({
            title: job.title || job.label || hostOfUrl(job.url),
            url: job.url || '',
            filename: (item && item.filename) || job.filename || '',
            status: state === 'complete' ? 'done' : 'error',
            error: state === 'complete' ? '' : (job.error || 'Download interrotto'),
            downloadId: delta.id
          }).catch(() => {});
        });
      }
    }
  }
  if (delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted')) {
    const success = delta.state.current === 'complete';
    if (job && job.seasonJobId) {
      seasonDownloadFinished(job, success).catch(() => {});
    } else {
      getSeason().then((season) => {
        if (season && season.currentDownloadId === delta.id && season.status === 'running') {
          seasonDownloadFinished({
            seasonJobId: season.id,
            episodeNumber: season.currentEpisode || 0,
            error: null
          }, success).catch(() => {});
        }
      }).catch(() => {});
    }
    const entry = blobUrls.get(delta.id);
    if (entry) {
      revokeBlob(entry.url);
      blobUrls.delete(delta.id);
    }
    scheduleWorkerClose();
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const senderTabId = sender.tab ? sender.tab.id : null;
  (async () => {
    try {
      if (!msg) return sendResponse({ ok: false });
      switch (msg.type) {
        case 'READY':
        case 'PING':
          return sendResponse({ ok: true, version: chrome.runtime.getManifest().version });

        case 'SNIFFER_EVENT': {
          if (senderTabId == null || !msg.payload || !msg.payload.url) return sendResponse({ ok: false });
          return sendResponse(await withTabLock(senderTabId, async () => {
            if (!(await getEnabled(senderTabId))) return { ok: true, ignored: true };
            if (msg.payload.kind === 'reset') {
              await clearTab(senderTabId);
              return { ok: true };
            }
            const map = await loadBuffer(senderTabId, sender.tab.url);
            merge(map, msg.payload);
            if (msg.payload.kind === 'manifest') await flushTab(senderTabId);
            else scheduleFlush(senderTabId);
            if (msg.payload.kind === 'manifest' || msg.payload.kind === 'file') seasonOnCandidate(senderTabId);
            return { ok: true };
          }));
        }

        case 'GET_STATE': {
          const tabId = msg.tabId != null ? msg.tabId : senderTabId;
          if (tabId == null) return sendResponse({ ok: false, error: 'tab mancante' });
          return sendResponse(await tabState(tabId));
        }

        case 'SET_ENABLED': {
          const tabId = msg.tabId != null ? msg.tabId : senderTabId;
          if (tabId == null) return sendResponse({ ok: false });
          enabledCache.set(tabId, !!msg.enabled);
          await storeSet({ ['enabled:' + tabId]: !!msg.enabled });
          return sendResponse({ ok: true, enabled: !!msg.enabled });
        }

        case 'CANCEL_DOWNLOAD': {
          return sendResponse(await cancelJob(msg.jobId));
        }

        case 'SHOW_DOWNLOAD': {
          try {
            if (msg.downloadId != null) chrome.downloads.show(msg.downloadId);
            else chrome.downloads.showDefaultFolder();
          } catch (_) {}
          return sendResponse({ ok: true });
        }

        case 'CLEAR_HISTORY': {
          historyCache = [];
          await storeRemove(HISTORY_KEY);
          return sendResponse({ ok: true });
        }

        case 'CLEAR_TAB': {
          const tabId = msg.tabId != null ? msg.tabId : senderTabId;
          if (tabId == null) return sendResponse({ ok: false });
          await withTabLock(tabId, () => clearTab(tabId));
          return sendResponse({ ok: true });
        }

        case 'DOWNLOAD': {
          const tabId = msg.tabId != null ? msg.tabId : senderTabId;
          if (tabId == null || !msg.item || !/^https?:\/\//i.test(msg.item.url || '')) {
            return sendResponse({ ok: false, error: 'URL non scaricabile' });
          }
          const job = await startDownload(tabId, msg.item);
          return sendResponse({ ok: true, job: snapshotJob(job) });
        }

        case 'START_SEASON': {
          return sendResponse(await startSeason(msg.meta, msg.folder));
        }

        case 'STOP_SEASON': {
          await stopSeason();
          return sendResponse({ ok: true });
        }

        case 'CLEAR_SEASON': {
          await clearSeason();
          return sendResponse({ ok: true });
        }

        case 'PAGE_CHANGED': {
          if (senderTabId != null) {
            const job = await getSeason();
            if (job && job.tabId === senderTabId && job.status === 'running' && job.phase === 'loading') {
              // SPA: l'URL cambia senza evento "loading" del tab.
              if (seasonNavTimer) { clearTimeout(seasonNavTimer); seasonNavTimer = null; }
              setTimeout(() => seasonOnTabComplete(senderTabId), 800);
            }
          }
          return sendResponse({ ok: true });
        }

        case 'PAGE_META': {
          const tabId = msg.tabId != null ? msg.tabId : senderTabId;
          if (tabId == null) return sendResponse({ ok: false, error: 'tab mancante' });
          const reply = await sendToTab(tabId, { type: 'GET_PAGE_META' });
          const meta = reply && reply.meta ? await seasonNextMeta(tabId, reply.meta) : null;
          return sendResponse(meta ? { ok: true, meta } : { ok: false, error: 'Pagina non leggibile' });
        }

        case 'WORKER_PROGRESS': {
          const job = jobs.get(msg.jobId);
          if (job) Object.assign(job, msg.progress || {}, { updatedAt: Date.now() });
          return sendResponse({ ok: true });
        }

        case 'WORKER_DONE': {
          let job = jobs.get(msg.jobId);
          if (!job) {
            job = { id: msg.jobId, tabId: null, url: '', status: 'working', done: 0, total: 0, bytes: 0, createdAt: Date.now() };
            jobs.set(job.id, job);
          }
          if (msg.directUrl) saveDirect(job, msg.directUrl, msg.filename);
          else if (msg.blobUrl) saveBlob(job, msg.blobUrl, msg.filename);
          else failJob(job, new Error('Risposta worker senza file'));
          return sendResponse({ ok: true });
        }

        case 'WORKER_ERROR': {
          const job = jobs.get(msg.jobId);
          if (job) failJob(job, new Error(msg.error || 'Errore sconosciuto'));
          return sendResponse({ ok: true });
        }

        default:
          return sendResponse({ ok: false, error: 'unknown message' });
      }
    } catch (err) {
      return sendResponse({ ok: false, error: String(err && err.message || err) });
    }
  })();
  return true;
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // Solo l'inizio di una vera navigazione: niente wipe su eventi ripetuti dello stesso load.
  if (changeInfo && changeInfo.status === 'loading' && changeInfo.url) {
    safe(withTabLock(tabId, () => clearTab(tabId)));
  }
  if (changeInfo && changeInfo.status === 'complete') {
    getSeason().then((job) => {
      if (job && job.tabId === tabId && job.status === 'running' && job.phase === 'loading') {
        setTimeout(() => seasonOnTabComplete(tabId), 500);
      }
    }).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === workerTabId) workerTabId = null;
  getSeason().then((job) => {
    if (job && job.tabId === tabId && (job.status === 'running' || job.status === 'starting')) {
      job.status = 'error';
      job.phase = 'error';
      job.tabId = null;
      job.error = 'Scheda della stagione chiusa';
      saveSeason().catch(() => {});
    }
  }).catch(() => {});
  buffers.delete(tabId);
  enabledCache.delete(tabId);
  tabQueues.delete(tabId);
  if (timers.has(tabId)) { clearTimeout(timers.get(tabId)); timers.delete(tabId); }
  storeRemove(keyFor(tabId));
  storeRemove('enabled:' + tabId);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const key of Object.keys(changes)) {
    if (!changes[key].newValue) continue;
    const tabId = Number(String(key).replace(STORE_PREFIX, ''));
    if (!Number.isNaN(tabId)) updateBadge(tabId, (changes[key].newValue.streams || []).length);
  }
});