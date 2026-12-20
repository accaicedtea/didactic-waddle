/**
 * StreamTube – popup: elenco degli stream rilevati sul tab attivo,
 * download diretto o assemblaggio HLS/DASH (con unione ffmpeg), avanzamento e filtri.
 */
'use strict';

const listEl = document.getElementById('list');
const originEl = document.getElementById('origin');
const versionEl = document.getElementById('version');
const countEl = document.getElementById('count');
const statusEl = document.getElementById('status');
const toggleBtn = document.getElementById('btn-toggle');
const copyBtn = document.getElementById('btn-copy');
const clearBtn = document.getElementById('btn-clear');
const siteBtn = document.getElementById('btn-site');
const settingsBtn = document.getElementById('btn-settings');
const seasonPanel = document.getElementById('season-panel');
const seasonTitle = document.getElementById('season-title');
const seasonSubtitle = document.getElementById('season-subtitle');
const seasonStart = document.getElementById('season-start');
const seasonActive = document.getElementById('season-active');
const seasonFolderInput = document.getElementById('season-folder');
const seasonSummary = document.getElementById('season-summary');
const seasonEpisodes = document.getElementById('season-episodes');
const seasonBtn = document.getElementById('btn-season');
const seasonStopBtn = document.getElementById('btn-stop-season');
const seasonClearBtn = document.getElementById('btn-clear-season');
const seasonNote = document.getElementById('season-note');
const seasonProgress = document.getElementById('season-progress');
const openFolderBtn = document.getElementById('btn-open-folder');
const activeBar = document.getElementById('active-bar');
const activeList = document.getElementById('active-list');
const historyPanel = document.getElementById('history-panel');
const historyList = document.getElementById('history-list');
const historyCount = document.getElementById('history-count');
const sniffDot = document.getElementById('sniff-dot');
const filterButtons = Array.from(document.querySelectorAll('#filters button'));

const state = {
  tabId: null,
  tab: null,
  streams: [],
  jobs: [],
  items: [],
  meta: null,
  season: null,
  downloads: [],
  history: [],
  historySig: '',
  seasonFolder: '',
  seasonFolderTouched: false,
  lastSeries: '',
  filter: 'all',
  enabled: true,
  version: '',
  busy: false,
  failures: 0,
  offlineError: '',
  error: '',
  errorUntil: 0,
  flash: '',
  flashUntil: 0
};

const KIND_LABEL = { manifest: 'MANIFEST', file: 'FILE', segment: 'SEGMENTO', mse: 'MSE', blob: 'BLOB', websocket: 'WS' };
const KIND_BADGE = { manifest: 'manifest', file: 'file', segment: 'segment', mse: 'mse', blob: 'blob' };
const KIND_RANK = { manifest: 0, file: 1, segment: 2 };

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

const call = (fn, ...args) => new Promise((resolve, reject) => {
  try {
    fn(...args, (result) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message)); else resolve(result);
    });
  } catch (err) {
    reject(err);
  }
});

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return parseFloat((bytes / Math.pow(1024, index)).toFixed(index ? 1 : 0)) + ' ' + units[index];
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch (_) { return String(url || '').slice(0, 40); }
}

function shortUrl(url) {
  const text = String(url || '').replace(/^https?:\/\//i, '');
  return text.length > 150 ? text.slice(0, 150) + '…' : text;
}

function isHttp(url) {
  return /^https?:\/\//i.test(String(url || ''));
}

function showError(message) {
  state.error = String(message || 'Errore');
  state.errorUntil = Date.now() + 6000;
  render();
}

function flash(message) {
  state.flash = String(message);
  state.flashUntil = Date.now() + 2500;
  render();
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch (_) {}
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try { document.execCommand('copy'); } finally { area.remove(); }
}

function openOptionsPage() {
  const fallback = () => {
    call(chrome.tabs.create, { url: chrome.runtime.getURL('options.html') }).catch((err) => showError(err.message));
  };
  try {
    chrome.runtime.openOptionsPage(() => {
      if (chrome.runtime.lastError) fallback();
    });
  } catch (_) {
    fallback();
  }
}

/* ------------------------------------------------------------------ */
/* YouTube: scegli la traccia audio da unire al video                   */
/* ------------------------------------------------------------------ */

function bestAudioFor(item) {
  if (!item || item.ytRole !== 'video' || !item.mediaId) return null;
  const audios = state.streams.filter((stream) =>
    stream.ytRole === 'audio' && stream.mediaId === item.mediaId && isHttp(stream.url));
  audios.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0) || (b.bytes || 0) - (a.bytes || 0));
  return audios[0] || null;
}

function queryRole(url) {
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

function manifestGroup(url) {
  try {
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname;
  } catch (_) {
    return url;
  }
}

function manifestAudioFor(item) {
  if (!item || item.kind !== 'manifest' || queryRole(item.url) !== 'video') return null;
  const group = manifestGroup(item.url);
  return state.streams.find((stream) =>
    stream.kind === 'manifest' &&
    stream.url !== item.url &&
    isHttp(stream.url) &&
    queryRole(stream.url) === 'audio' &&
    manifestGroup(stream.url) === group) || null;
}

function manifestTitle(item) {
  if (!item || item.kind !== 'manifest') return '';
  const role = queryRole(item.url);
  if (!role) return '';
  let rendition = '';
  try {
    const params = new URL(item.url).searchParams;
    rendition = params.get('rendition') || params.get('quality') || params.get('res') || '';
  } catch (_) {}
  return (role === 'audio' ? 'Audio' : 'Video') + (rendition ? ' ' + rendition : '');
}

function roleRank(item) {
  if (item.kind !== 'manifest') return 0;
  const role = queryRole(item.url);
  if (role === 'video') return 0;
  if (role === 'audio') return 2;
  return 1;
}

/* ------------------------------------------------------------------ */
/* render                                                              */
/* ------------------------------------------------------------------ */

function matchesFilter(item) {
  switch (state.filter) {
    case 'manifest': return item.kind === 'manifest';
    case 'file': return item.kind === 'file';
    case 'segment': return item.kind === 'segment';
    case 'other': return !['manifest', 'file', 'segment'].includes(item.kind);
    default: return true;
  }
}

function jobFor(item) {
  let found = null;
  for (const job of state.jobs) {
    if (job.url !== item.url) continue;
    if (!found || job.createdAt > found.createdAt) found = job;
  }
  return found;
}

function jobPercent(job) {
  if (!job) return 0;
  if (job.status === 'downloading' || job.status === 'done') return 100;
  if (job.status === 'working') {
    if (job.phase === 'ffmpeg' && Number.isFinite(job.progress)) return Math.min(99, Math.round(job.progress * 100));
    if (job.total) return Math.min(99, Math.round(((job.done || 0) / job.total) * 100));
    return 5;
  }
  return 0;
}

function jobLabel(job) {
  if (!job) return '';
  if (job.status === 'working') {
    const percent = jobPercent(job);
    return (job.message || job.phase || 'Preparazione') +
      (percent > 5 ? ' · ' + percent + '%' : '') +
      (job.bytes ? ' · ' + formatBytes(job.bytes) : '');
  }
  if (job.status === 'downloading') return 'Salvataggio nel browser…';
  if (job.status === 'done') return 'Download completato';
  if (job.status === 'error') {
    return /^annullato$/i.test(job.error || '') ? 'Annullato' : 'Errore: ' + (job.error || 'sconosciuto');
  }
  return '';
}

function itemHtml(item, index) {
  const job = jobFor(item);
  const url = String(item.url || '');
  const downloadable = isHttp(url);
  const working = !!job && (job.status === 'working' || job.status === 'downloading');
  const badges = [];
  if (item.contentType) badges.push('<span class="badge">' + escapeHtml(item.contentType) + '</span>');
  if (item.bytes) badges.push('<span class="badge">' + formatBytes(item.bytes) + '</span>');
  if (item.hits > 1) badges.push('<span class="badge">' + item.hits + ' hit</span>');
  if (item.note) badges.push('<span class="badge">' + escapeHtml(item.note) + '</span>');
  if (item.ytRole === 'video') {
    const audio = bestAudioFor(item);
    badges.push('<span class="badge">' + (audio ? 'audio incluso' : 'senza audio') + '</span>');
  }
  if (item.kind === 'manifest' && queryRole(item.url) === 'video') {
    badges.push('<span class="badge">' + (manifestAudioFor(item) ? 'audio incluso' : 'senza audio') + '</span>');
  }
  if (item.kind === 'manifest' && queryRole(item.url) === 'audio') {
    badges.push('<span class="badge">solo audio</span>');
  }

  const manifestName = manifestTitle(item);
  const title = item.label || (manifestName ? manifestName + ' — ' + hostOf(url) : hostOf(url));
  const percent = jobPercent(job);
  return '<article class="item' + (job && job.status === 'error' ? ' error' : '') + '">' +
    '<div class="item-head"><span class="kind">' + escapeHtml(KIND_LABEL[item.kind] || String(item.kind || '?')) + '</span></div>' +
    '<div class="title">' + escapeHtml(title) + '</div>' +
    '<div class="url" title="' + escapeHtml(url) + '">' + escapeHtml(shortUrl(url)) + '</div>' +
    (badges.length ? '<div class="badges">' + badges.join('') + '</div>' : '') +
    '<div class="actions">' +
      (downloadable ? '<button class="btn primary" data-act="download" data-i="' + index + '"' + (working ? ' disabled' : '') + '>' + (working ? 'In corso…' : 'Scarica') + '</button>' : '') +
      (downloadable ? '<button class="btn ghost" data-act="open" data-i="' + index + '"><svg class="icon"><use href="#i-external"/></svg>Apri</button>' : '') +
    '</div>' +
    (job ? '<div class="bar"><div style="width:' + percent + '%"></div></div>' +
      '<div class="job ' + job.status + '">' + escapeHtml(jobLabel(job)) + '</div>' : '') +
    '</article>';
}

function seasonStatusLabel(status) {
  switch (status) {
    case 'queued': return 'in coda';
    case 'downloading': return 'download…';
    case 'done': return 'fatto';
    case 'error': return 'errore';
    default: return String(status || '');
  }
}

function frameSummary(meta) {
  const list = meta.frameList || [];
  if (!list.length) return ' · ' + (meta.frames || 0) + ' frame';
  return ' · ' + list.map((item) => item.host + (item.script ? ' ✓' : ' ✗')).join(' · ');
}

function renderSeason() {
  const job = state.season;
  const meta = state.meta;
  const showStart = !job && meta && (meta.next || (meta.season && meta.episode));
  const hasVideo = state.streams.some((item) => item.kind === 'manifest' || item.kind === 'file');
  seasonNote.hidden = true;
  if (!job && !showStart) {
    seasonPanel.hidden = true;
    if (meta && hasVideo) {
      seasonNote.hidden = false;
      seasonNote.textContent = 'Serie TV: pulsante “prossimo episodio” non trovato' + frameSummary(meta);
    }
    return;
  }
  seasonPanel.hidden = false;
  seasonTitle.textContent = (job ? job.folderBase : (meta.series || 'Serie TV')) || 'Serie TV';

  const bits = [];
  const seasonNumber = job ? job.season : (meta.season || 0);
  const episodeNumber = job ? (job.currentEpisode || 0) : (meta.episode || 0);
  if (seasonNumber) bits.push('Stagione ' + seasonNumber);
  if (episodeNumber) bits.push('Episodio ' + episodeNumber);
  if (!job && meta) {
    bits.push(meta.next ? 'prossimo episodio trovato' : 'pulsante prossimo episodio non trovato' + frameSummary(meta));
  }
  seasonSubtitle.textContent = bits.join(' · ');

  seasonStart.hidden = !showStart;
  seasonActive.hidden = !job;

  if (showStart) {
    if (!state.seasonFolderTouched && meta.series && meta.series !== state.lastSeries) {
      state.lastSeries = meta.series;
      state.seasonFolder = meta.series;
    }
    if (document.activeElement !== seasonFolderInput) {
      seasonFolderInput.value = state.seasonFolder || meta.series || '';
    }
    seasonBtn.disabled = false;
  }

  if (!job) return;

  const done = job.episodes.filter((episode) => episode.status === 'done').length;
  const failed = job.episodes.filter((episode) => episode.status === 'error').length;
  const statusText = (job.status === 'running' || job.status === 'starting') ? 'in corso'
    : job.status === 'done' ? 'completata'
    : job.status === 'stopped' ? 'fermata'
    : job.status === 'error' ? 'errore' : job.status;
  seasonSummary.textContent = 'Cartella: ' + job.folderBase + ' · ' + done + ' completati' +
    (failed ? ' · ' + failed + ' errori' : '') + ' · ' + statusText +
    (job.error ? ' · ' + job.error : '') +
    (job.message ? ' · ' + job.message : '');

  seasonEpisodes.innerHTML = job.episodes.map((episode) => (
    '<li class="' + escapeHtml(episode.status || '') + '">' +
      '<span>Episodio ' + String(episode.number).padStart(2, '0') +
        (episode.title ? ' - ' + escapeHtml(episode.title) : '') + '</span>' +
      '<span class="status">' + escapeHtml(seasonStatusLabel(episode.status)) + '</span>' +
    '</li>'
  )).join('');

  const total = Math.max(1, job.episodes.length);
  const percent = job.status === 'done' ? 100 : Math.round((done / total) * 100);
  seasonProgress.classList.toggle('active', job.status === 'running' || job.status === 'starting' || job.status === 'done');
  seasonProgress.firstElementChild.style.width = percent + '%';

  const running = job.status === 'running' || job.status === 'starting';
  seasonStopBtn.hidden = !running;
  seasonClearBtn.hidden = running;
  openFolderBtn.hidden = running;
}

function renderActive() {
  const list = state.downloads || [];
  activeBar.hidden = !list.length;
  activeList.innerHTML = list.map((job) => {
    const active = job.status === 'working' || job.status === 'downloading';
    return '<li class="active-row">' +
      '<div class="row-top">' +
        '<span class="name">' + escapeHtml(job.title || job.label || hostOf(job.url)) + '</span>' +
        '<span class="state">' + escapeHtml(jobLabel(job)) + '</span>' +
        (active ? '<button class="icon-btn" data-cancel="' + escapeHtml(job.id) + '" title="Annulla download"><svg class="icon"><use href="#i-x"/></svg></button>' : '') +
      '</div>' +
      (active ? '<div class="bar"><div style="width:' + jobPercent(job) + '%"></div></div>' : '') +
      '</li>';
  }).join('');
}

function renderHistory() {
  const list = state.history || [];
  historyPanel.hidden = !list.length;
  const sig = list.map((entry) => entry.id + ':' + entry.status).join('|');
  if (sig === state.historySig) return;
  state.historySig = sig;
  historyCount.textContent = String(list.length);
  historyList.innerHTML = list.map((entry) => {
    const when = new Date(entry.at || Date.now());
    const date = when.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit' }) + ' ' +
      when.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
    const name = entry.filename ? String(entry.filename).split(/[\\/]/).pop() : '';
    const outcome = entry.status === 'done' ? 'completato' : (entry.error || 'errore');
    const sub = [date, name, outcome].filter(Boolean).join(' · ');
    return '<li class="history-row ' + escapeHtml(entry.status || '') + '">' +
      '<div class="info">' +
        '<div class="name">' + escapeHtml(entry.title || hostOf(entry.url)) + '</div>' +
        '<div class="meta" title="' + escapeHtml(entry.filename || '') + '">' + escapeHtml(sub) + '</div>' +
      '</div>' +
      (entry.downloadId != null ? '<button class="btn ghost" data-show="' + escapeHtml(entry.downloadId) + '">Mostra</button>' : '') +
      '</li>';
  }).join('') + '<li><button class="btn ghost history-clear" data-history="clear">Svuota cronologia</button></li>';
}

function render() {
  const now = Date.now();
  versionEl.textContent = state.version ? 'v' + state.version : '';
  renderActive();
  renderHistory();

  if (state.tabId == null) {
    originEl.textContent = '—';
    seasonPanel.hidden = true;
    listEl.innerHTML = '<p class="empty">Apri una pagina web e avvia un video.</p>';
    countEl.textContent = '0 voci';
    return;
  }

  renderSeason();

  originEl.textContent = hostOf(state.tab && state.tab.url) || '—';
  toggleBtn.innerHTML = '<svg class="icon"><use href="#i-' + (state.enabled ? 'pause' : 'play') + '"/></svg>';
  toggleBtn.title = state.enabled ? 'Sniffer attivo: clicca per fermarlo' : 'Sniffer fermo: clicca per attivarlo';
  sniffDot.classList.toggle('off', !state.enabled);
  sniffDot.title = state.enabled ? 'Sniffer attivo' : 'Sniffer fermo';

  const items = state.streams.filter(matchesFilter).sort((a, b) => {
    const rankA = KIND_RANK[a.kind] != null ? KIND_RANK[a.kind] : 3;
    const rankB = KIND_RANK[b.kind] != null ? KIND_RANK[b.kind] : 3;
    return (rankA - rankB) || (roleRank(a) - roleRank(b)) || ((b.ts || 0) - (a.ts || 0));
  });
  state.items = items;

  const banner = state.offlineError
    ? '<p class="banner">Background non raggiungibile: ricarica l\'estensione. ' + escapeHtml(state.offlineError) + '</p>'
    : '';
  const noDownloadable = items.length > 0 && !items.some((item) => isHttp(item.url));
  const hint = noDownloadable
    ? '<p class="hint">Ci sono solo stream blob/MSE: non hanno un file scaricabile (spesso DRM).</p>'
    : '';

  const scrollTop = listEl.scrollTop;
  if (!items.length) {
    listEl.innerHTML = banner + '<p class="empty">' +
      (state.streams.length ? 'Nessun elemento in questo filtro.' : 'Nessuno stream rilevato: avvia la riproduzione sul sito.') +
      '</p>';
  } else {
    listEl.innerHTML = banner + hint + items.map(itemHtml).join('');
  }
  listEl.scrollTop = scrollTop;

  countEl.textContent = (items.length === state.streams.length
    ? items.length + ' voci'
    : items.length + '/' + state.streams.length + ' voci');

  const running = state.jobs.find((job) => job.status === 'working' || job.status === 'downloading');
  if (state.error && state.errorUntil > now) {
    statusEl.textContent = 'Errore: ' + state.error;
    statusEl.className = 'error-text';
  } else if (state.flash && state.flashUntil > now) {
    statusEl.textContent = state.flash;
    statusEl.className = 'muted';
  } else {
    statusEl.textContent = running ? jobLabel(running) : '';
    statusEl.className = 'muted';
  }
}

/* ------------------------------------------------------------------ */
/* sync con il background                                              */
/* ------------------------------------------------------------------ */

async function refresh() {
  if (state.tabId == null || state.busy) return;
  state.busy = true;
  try {
    const tabs = await call(chrome.tabs.query, { active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (!tab || tab.id == null) return;
    state.tabId = tab.id;
    state.tab = tab;
    const reply = await call(chrome.runtime.sendMessage, { type: 'GET_STATE', tabId: state.tabId });
    if (reply && reply.ok) {
      state.streams = reply.streams || [];
      state.jobs = reply.jobs || [];
      state.season = reply.season || null;
      state.downloads = reply.downloads || [];
      state.history = reply.history || [];
      state.enabled = reply.enabled !== false;
      state.version = reply.version || state.version;
      state.failures = 0;
      state.offlineError = '';
    } else {
      state.failures++;
      if (reply && reply.error) state.offlineError = reply.error;
    }
    try {
      const metaReply = await call(chrome.runtime.sendMessage, { type: 'PAGE_META', tabId: state.tabId });
      state.meta = metaReply && metaReply.ok ? metaReply.meta : null;
    } catch (_) {
      state.meta = null;
    }
  } catch (err) {
    state.failures++;
    if (state.failures >= 2) state.offlineError = String(err && err.message || err);
    console.error('[StreamTube] background:', err);
  } finally {
    state.busy = false;
  }
  render();
}

async function downloadItem(item) {
  if (!isHttp(item.url)) throw new Error('URL non scaricabile');
  const audio = bestAudioFor(item);
  const manifestAudio = manifestAudioFor(item);
  const reply = await call(chrome.runtime.sendMessage, {
    type: 'DOWNLOAD',
    tabId: state.tabId,
    item: {
      url: item.url,
      kind: item.kind,
      contentType: item.contentType,
      mime: item.mime,
      headers: item.headers || {},
      label: item.label || '',
      title: (state.tab && state.tab.title) || '',
      audio: audio ? { url: audio.url, mime: audio.mime, headers: audio.headers || {} } : null,
      manifestAudio: manifestAudio ? { url: manifestAudio.url, headers: manifestAudio.headers || {} } : null
    }
  });
  if (!reply || !reply.ok) throw new Error((reply && reply.error) || 'Download non avviato');
  flash(audio || manifestAudio ? 'Unione video+audio in corso…' : 'Download avviato');
}

/* ------------------------------------------------------------------ */
/* events                                                              */
/* ------------------------------------------------------------------ */

filterButtons.forEach((button) => {
  button.addEventListener('click', () => {
    state.filter = button.dataset.filter || 'all';
    filterButtons.forEach((other) => other.classList.toggle('active', other === button));
    render();
  });
});

toggleBtn.addEventListener('click', async () => {
  if (state.tabId == null) return;
  const enabled = !state.enabled;
  try {
    await call(chrome.runtime.sendMessage, { type: 'SET_ENABLED', tabId: state.tabId, enabled });
    state.enabled = enabled;
    render();
  } catch (err) {
    showError(err.message);
  }
});

siteBtn.addEventListener('click', () => {
  if (typeof StreamTubeSite === 'undefined') {
    showError('Impostazioni non caricate');
    return;
  }
  StreamTubeSite.get((settings) => {
    if (!settings.siteUrl) {
      openOptionsPage();
      return;
    }
    call(chrome.tabs.create, { url: settings.siteUrl }).catch((err) => showError(err.message));
  });
});

settingsBtn.addEventListener('click', openOptionsPage);

copyBtn.addEventListener('click', async () => {
  try {
    await copyText(JSON.stringify(state.streams, null, 2));
    flash('Elenco copiato');
  } catch (err) {
    showError(err.message);
  }
});

clearBtn.addEventListener('click', async () => {
  if (state.tabId == null) return;
  try {
    await call(chrome.runtime.sendMessage, { type: 'CLEAR_TAB', tabId: state.tabId });
    state.streams = [];
    state.jobs = [];
    render();
  } catch (err) {
    showError(err.message);
  }
});

openFolderBtn.addEventListener('click', () => {
  try { chrome.downloads.showDefaultFolder(); } catch (err) { showError(err.message); }
});

activeList.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-cancel]');
  if (!button || button.disabled) return;
  button.disabled = true;
  try {
    await call(chrome.runtime.sendMessage, { type: 'CANCEL_DOWNLOAD', jobId: button.dataset.cancel });
    await refresh();
  } catch (err) {
    showError(err.message);
  }
});

historyList.addEventListener('click', async (event) => {
  const show = event.target.closest('button[data-show]');
  if (show) {
    try {
      await call(chrome.runtime.sendMessage, { type: 'SHOW_DOWNLOAD', downloadId: Number(show.dataset.show) });
    } catch (err) {
      showError(err.message);
    }
    return;
  }
  const clear = event.target.closest('button[data-history]');
  if (clear) {
    try {
      await call(chrome.runtime.sendMessage, { type: 'CLEAR_HISTORY' });
      state.history = [];
      state.historySig = '';
      renderHistory();
    } catch (err) {
      showError(err.message);
    }
  }
});

seasonFolderInput.addEventListener('input', () => {
  state.seasonFolderTouched = true;
  state.seasonFolder = seasonFolderInput.value;
});

seasonBtn.addEventListener('click', async () => {
  if (!state.meta) return;
  seasonBtn.disabled = true;
  try {
    const reply = await call(chrome.runtime.sendMessage, {
      type: 'START_SEASON',
      meta: state.meta,
      folder: seasonFolderInput.value
    });
    if (!reply || !reply.ok) throw new Error((reply && reply.error) || 'Avvio non riuscito');
    state.season = reply.season || null;
    flash('Download stagione avviato');
    await refresh();
  } catch (err) {
    seasonBtn.disabled = false;
    showError(err.message);
  }
});

seasonStopBtn.addEventListener('click', async () => {
  try {
    await call(chrome.runtime.sendMessage, { type: 'STOP_SEASON' });
    await refresh();
  } catch (err) {
    showError(err.message);
  }
});

seasonClearBtn.addEventListener('click', async () => {
  try {
    await call(chrome.runtime.sendMessage, { type: 'CLEAR_SEASON' });
    state.season = null;
    render();
  } catch (err) {
    showError(err.message);
  }
});

listEl.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-act]');
  if (!button || button.disabled) return;
  const item = state.items[Number(button.dataset.i)];
  if (!item) return;

  if (button.dataset.act === 'open') {
    try { await call(chrome.tabs.create, { url: item.url }); } catch (err) { showError(err.message); }
    return;
  }

  button.disabled = true;
  button.textContent = 'Avvio…';
  try {
    await downloadItem(item);
    setTimeout(refresh, 300);
  } catch (err) {
    button.disabled = false;
    button.textContent = 'Scarica';
    showError(err.message);
  }
});

(async function init() {
  try {
    const tabs = await call(chrome.tabs.query, { active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (tab && tab.id != null) {
      state.tabId = tab.id;
      state.tab = tab;
      await refresh();
    } else {
      render();
    }
  } catch (err) {
    showError(err.message);
  }
  setInterval(refresh, 1000);
})();