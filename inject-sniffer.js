/**
 * StreamTube – sniffer nel MAIN world.
 * Hooka: fetch, XMLHttpRequest, MediaSource/SourceBuffer, HTMLMediaElement,
 *        URL.createObjectURL, WebSocket e (su YouTube) le risposte /youtubei/v1/player.
 * Non usa API di estensione: parla con content.js via postMessage.
 */
(() => {
  'use strict';
  if (window.__streamTubeSniffer) return;
  window.__streamTubeSniffer = true;

  const FLAG = '__streamtube';
  const MAX_EVENTS = 600;
  const events = new Map();

  const IGNORE = [
    /^data:/i, /^chrome-extension:/i, /^moz-extension:/i,
    /\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|css|map)(\?|#|$)/i,
    /google-analytics|googletagmanager|doubleclick|facebook\.(com|net)|connect\.facebook/i,
    /\/(analytics|beacon|collect|pixel|telemetry|heartbeat|ping)(\/|\?|$)/i
  ];

  const MANIFEST_RE = /\.(m3u8|mpd|ism|f4m)(\?|#|$)/i;
  const SEGMENT_EXT_RE = /\.(ts|m4s|m4v|m4f)(\?|#|$)/i;
  const FILE_EXT_RE = /\.(mp4|webm|mkv|mov|mp3|m4a|m4b|aac|flac|ogg|opus|wav)(\?|#|$)/i;

  function isIgnored(url) {
    try {
      if (IGNORE.some((re) => re.test(url))) return true;
      // YouTube adaptive: il player chiede decine di chunk con range=: il file completo
      // arriva dal player response (vedi reportYouTube), non da qui.
      if (/googlevideo\.com\/videoplayback/i.test(url) && /[?&](range|rn)=/i.test(url)) return true;
      return false;
    } catch (_) {
      return false;
    }
  }

  function classify(url, contentType) {
    const ct = String(contentType || '').toLowerCase();
    if (MANIFEST_RE.test(url) || /mpegurl|dash\+xml/.test(ct)) return 'manifest';
    if (SEGMENT_EXT_RE.test(url) || /mp2t/.test(ct)) return 'segment';
    if (FILE_EXT_RE.test(url) || /^(video|audio)\//.test(ct)) return 'file';
    return 'other';
  }

  function post(rec) {
    try { window.postMessage({ [FLAG]: true, type: 'event', payload: rec }, '*'); } catch (_) {}
  }

  function report(kind, data) {
    if (!data || !data.url) return;
    // Richieste generiche (JS, JSON, API) non interessano: niente rumore nella popup.
    if (kind === 'other' || kind === 'error') return;
    if (isIgnored(data.url)) return;
    const key = kind + '|' + data.url;
    const prev = events.get(key);
    const rec = {
      kind,
      url: data.url,
      method: data.method || 'GET',
      status: data.status != null ? data.status : (prev ? prev.status : null),
      contentType: data.contentType || (prev ? prev.contentType : null),
      bytes: data.bytes != null ? data.bytes : (prev ? prev.bytes : null),
      mime: data.mime || (prev ? prev.mime : null),
      label: data.label || (prev ? prev.label : null),
      note: data.note || (prev ? prev.note : null),
      headers: data.headers || (prev ? prev.headers : null),
      mediaId: data.mediaId || (prev ? prev.mediaId : null),
      ytRole: data.ytRole || (prev ? prev.ytRole : null),
      bitrate: data.bitrate != null ? data.bitrate : (prev ? prev.bitrate : null),
      hits: (prev ? prev.hits || 1 : 0) + 1,
      ts: Date.now()
    };
    events.set(key, rec);
    if (events.size > MAX_EVENTS) {
      for (const [oldKey] of events) { events.delete(oldKey); break; }
    }
    // I segmenti ripetuti e i chunk MSE non vanno inviati ogni volta.
    if (prev && kind === 'segment' && rec.hits > 3 && rec.status === prev.status) return;
    if (prev && kind === 'mse' && rec.hits > 2) return;
    post(rec);
  }

  function headersToObject(headers) {
    const out = {};
    try {
      if (!headers) return out;
      if (typeof headers.forEach === 'function') headers.forEach((value, key) => { out[key] = value; });
      else if (Array.isArray(headers)) headers.forEach((pair) => { out[pair[0]] = pair[1]; });
      else Object.assign(out, headers);
    } catch (_) {}
    return out;
  }

  function requestHeaders(input, init) {
    try {
      if (init && init.headers) return headersToObject(init.headers);
      if (input && typeof input !== 'string' && input.headers) return headersToObject(input.headers);
    } catch (_) {}
    return {};
  }

  /* ---------- YouTube player response ---------- */

  const IS_YT = /(^|\.)youtube\.com$/i.test(location.hostname);
  const YT_PLAYER_RE = /\/youtubei\/v1\/player(?:[/?]|$)/;

  function ytUrlOf(format) {
    if (!format || typeof format.url !== 'string' || !/^https?:/i.test(format.url)) return null;
    try {
      const url = new URL(format.url);
      url.searchParams.delete('range');
      url.searchParams.delete('rn');
      return url.href;
    } catch (_) {
      return format.url;
    }
  }

  function reportYouTube(json) {
    const data = json && json.streamingData;
    if (!data) return false;
    let mediaId = (json.videoDetails && json.videoDetails.videoId) || '';
    const formats = [].concat(data.formats || [], data.adaptiveFormats || []);
    for (const format of formats) {
      const url = ytUrlOf(format);
      if (!url) continue; // signatureCipher senza URL diretto: non decifrabile qui
      if (!mediaId) {
        try { mediaId = new URL(url).searchParams.get('id') || ''; } catch (_) {}
      }
      const mime = String(format.mimeType || '');
      const isAudio = /^audio\//i.test(mime);
      const isVideo = /^video\//i.test(mime);
      if (!isAudio && !isVideo) continue;
      const hasAudio = isAudio || /mp4a|opus|ac-3|ec-3/i.test(mime);
      const hasVideo = isVideo || /avc1|vp9|vp09|av01|hev1|hvc1/i.test(mime);
      const role = hasAudio && hasVideo ? 'muxed' : hasAudio ? 'audio' : 'video';
      const tags = [];
      if (format.qualityLabel) tags.push(format.qualityLabel);
      if (format.bitrate) tags.push(Math.round(format.bitrate / 1000) + ' kbps');
      if (!hasVideo && format.audioChannels) tags.push(format.audioChannels + 'ch');
      report('file', {
        url,
        contentType: mime.split(';')[0],
        mime,
        bytes: format.contentLength ? Number(format.contentLength) || null : null,
        bitrate: Number(format.bitrate) || null,
        mediaId,
        ytRole: role,
        label: 'YouTube • ' + (role === 'muxed' ? 'video+audio' : role === 'audio' ? 'solo audio' : 'solo video') +
          (tags.length ? ' • ' + tags.join(' • ') : ''),
        note: 'itag ' + format.itag
      });
    }
    return true;
  }

  function harvestInitialPlayer() {
    try {
      const player = window.ytInitialPlayerResponse;
      if (player && player.streamingData) return reportYouTube(player);
    } catch (_) {}
    return false;
  }

  /* ---------- fetch ---------- */

  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function (input, init) {
      let url = '';
      try {
        url = typeof input === 'string' ? input : (input && input.url) || String(input);
      } catch (_) {}
      const method = (init && init.method) || (input && input.method) || 'GET';
      const headers = requestHeaders(input, init);
      const promise = nativeFetch.apply(this, arguments);
      promise.then(
        (res) => {
          const finalUrl = res.url || url;
          const ct = res.headers && res.headers.get ? res.headers.get('content-type') : null;
          report(classify(finalUrl, ct), {
            url: finalUrl,
            method,
            headers,
            status: res.status,
            contentType: ct,
            bytes: parseInt(res.headers.get('content-length') || '0', 10) || null
          });
          if (IS_YT && YT_PLAYER_RE.test(finalUrl)) {
            try { res.clone().json().then(reportYouTube).catch(() => {}); } catch (_) {}
          }
        },
        () => {}
      );
      return promise;
    };
  }

  /* ---------- XMLHttpRequest ---------- */

  const nativeOpen = XMLHttpRequest.prototype.open;
  const nativeSend = XMLHttpRequest.prototype.send;
  const nativeSetHeader = XMLHttpRequest.prototype.setRequestHeader;

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__st = { method: String(method || 'GET').toUpperCase(), url: String(url), headers: {} };
    return nativeOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (key, value) {
    if (this.__st) this.__st.headers[key] = value;
    return nativeSetHeader.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    const info = this.__st;
    if (info) {
      this.addEventListener('loadend', () => {
        let ct = null;
        let text = null;
        try {
          ct = this.getResponseHeader('content-type');
          if (!this.responseType || this.responseType === 'text') text = this.responseText;
        } catch (_) {}
        const finalUrl = this.responseURL || info.url;
        report(classify(finalUrl, ct), {
          url: finalUrl,
          method: info.method,
          headers: info.headers,
          status: this.status,
          contentType: ct,
          bytes: text ? text.length : null
        });
        if (IS_YT && text && YT_PLAYER_RE.test(finalUrl)) {
          try { reportYouTube(JSON.parse(text)); } catch (_) {}
        }
      });
    }
    return nativeSend.apply(this, arguments);
  };

  /* ---------- Media Source Extensions ---------- */

  const msProto = window.MediaSource && window.MediaSource.prototype;
  if (msProto && msProto.addSourceBuffer) {
    const nativeAdd = msProto.addSourceBuffer;
    msProto.addSourceBuffer = function (mime) {
      report('mse', { url: 'mse://sourcebuffer', contentType: 'mse', mime: String(mime), note: 'addSourceBuffer' });
      return nativeAdd.apply(this, arguments);
    };
  }

  const sbProto = window.SourceBuffer && window.SourceBuffer.prototype;
  if (sbProto && sbProto.appendBuffer) {
    const nativeAppend = sbProto.appendBuffer;
    sbProto.appendBuffer = function (chunk) {
      try {
        let view;
        if (chunk instanceof ArrayBuffer) view = new Uint8Array(chunk);
        else if (ArrayBuffer.isView(chunk)) view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        if (view && view.length) {
          const fourcc = String.fromCharCode(view[4], view[5], view[6], view[7]);
          const container =
            view[0] === 0x47 ? 'MPEG-TS'
              : fourcc === 'ftyp' ? 'fMP4'
              : (view[0] === 0x1a && view[1] === 0x45 && view[2] === 0xdf && view[3] === 0xa3) ? 'Matroska/WebM'
              : 'unknown';
          report('mse', { url: 'mse://buffer', contentType: container, bytes: view.length, note: 'appendBuffer' });
        }
      } catch (_) {}
      return nativeAppend.apply(this, arguments);
    };
  }

  /* ---------- <video>/<audio> src e blob ---------- */

  function hookMediaSrc(proto) {
    const desc = Object.getOwnPropertyDescriptor(proto, 'src');
    if (!desc || !desc.set) return;
    Object.defineProperty(proto, 'src', {
      configurable: true,
      enumerable: desc.enumerable,
      get() { return desc.get.call(this); },
      set(value) {
        const url = String(value);
        if (/^blob:/i.test(url)) {
          report('blob', { url, contentType: 'blob', note: this.tagName.toLowerCase() + '.src' });
        } else if (url) {
          const kind = classify(url, null);
          report(kind === 'other' ? 'file' : kind, { url, note: this.tagName.toLowerCase() + '.src' });
        }
        desc.set.call(this, url);
      }
    });
  }
  if (window.HTMLMediaElement) hookMediaSrc(HTMLMediaElement.prototype);

  function inspectMediaElement(el) {
    if (!el) return;
    let url = '';
    try { url = el.currentSrc || el.src || ''; } catch (_) {}
    if (!url) return;
    const note = (el.tagName || 'media').toLowerCase() + ' element';
    if (/^blob:/i.test(url)) {
      report('blob', { url, contentType: 'blob', note });
      return;
    }
    const kind = classify(url, null);
    report(kind === 'other' ? 'file' : kind, { url, note });
  }

  function scanMedia() {
    try { document.querySelectorAll('video,audio').forEach(inspectMediaElement); } catch (_) {}
  }

  ['loadstart', 'loadedmetadata', 'play'].forEach((type) => {
    document.addEventListener(type, (event) => inspectMediaElement(event.target), true);
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scanMedia, { once: true });
  else scanMedia();

  const nativeCreateObjectURL = URL.createObjectURL;
  if (typeof nativeCreateObjectURL === 'function') {
    URL.createObjectURL = function (obj) {
      const url = nativeCreateObjectURL.apply(this, arguments);
      try {
        if (obj instanceof Blob) {
          report('blob', { url, contentType: obj.type || 'blob', bytes: obj.size, note: 'createObjectURL' });
        }
      } catch (_) {}
      return url;
    };
  }

  /* ---------- WebSocket ---------- */

  if (window.WebSocket) {
    const NativeWS = window.WebSocket;
    window.WebSocket = function (url, protocols) {
      try { report('websocket', { url: String(url), contentType: 'websocket' }); } catch (_) {}
      return protocols === undefined ? new NativeWS(url) : new NativeWS(url, protocols);
    };
    window.WebSocket.prototype = NativeWS.prototype;
  }

  /* ---------- YouTube: player response iniziale e navigazione SPA ---------- */

  if (IS_YT) {
    let navigations = 0;
    window.addEventListener('yt-navigate-finish', () => {
      if (navigations++ === 0) return; // primo caricamento: nessun reset
      // ytInitialPlayerResponse resta quello del primo video: non riusarlo dopo una
      // navigazione SPA, i nuovi formati arrivano da /youtubei/v1/player.
      events.clear();
      post({ kind: 'reset', url: location.href, contentType: null, ts: Date.now() });
    });

    let tries = 0;
    const timer = setInterval(() => {
      if (harvestInitialPlayer() || ++tries > 30) clearInterval(timer);
    }, 1000);
  }
})();