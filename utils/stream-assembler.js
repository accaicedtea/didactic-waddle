/**
 * StreamTube — assembler per download HLS (.m3u8) e DASH (.mpd).
 * Gira dove esistono DOM e ffmpeg.wasm: offscreen document (Chrome) o tab worker (Firefox).
 * Se HLS/DASH hanno tracce audio separate, video e audio vengono uniti con ffmpeg.
 *
 * API: StreamAssembler.assemble({url, headers, title}, onProgress)
 *      StreamAssembler.mergeUrls({media:[...], outputExt, title}, onProgress)
 */
(function (root) {
  'use strict';

  const CONCURRENCY = 4;
  const MAX_SEGMENTS = 200000; // solo anti-loop per playlist patologiche

  /* ------------------------------------------------------------------ */
  /* helpers                                                             */
  /* ------------------------------------------------------------------ */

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
      const path = new URL(url).pathname;
      const last = decodeURIComponent((path.split('/').pop() || '').trim());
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

  function resolveUrl(rel, base) {
    try { return new URL(rel, base || undefined).href; } catch (_) { return String(rel); }
  }

  function cleanHeaders(headers) {
    const skip = { range: 1, 'if-range': 1, host: 1, 'content-length': 1, 'accept-encoding': 1, cookie: 1, origin: 1, referer: 1 };
    const out = {};
    for (const key of Object.keys(headers || {})) {
      if (!skip[key.toLowerCase()]) out[key] = headers[key];
    }
    return out;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Segnale di annullamento del job corrente (impostato dal worker).
  let abortSignal = null;
  function setAbortSignal(signal) { abortSignal = signal || null; }
  function checkAborted() {
    if (!abortSignal || !abortSignal.aborted) return;
    const err = new Error('Annullato');
    err.name = 'AbortError';
    throw err;
  }

  async function fetchText(url, headers) {
    checkAborted();
    const res = await fetch(url, { headers: cleanHeaders(headers), credentials: 'include', signal: abortSignal || undefined });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' sulla playlist');
    return { text: await res.text(), finalUrl: res.url || url };
  }

  async function fetchBuffer(url, headers, range) {
    let last;
    for (let attempt = 0; attempt < 3; attempt++) {
      checkAborted();
      try {
        const h = cleanHeaders(headers);
        if (range) h.Range = range;
        const res = await fetch(url, { headers: h, credentials: 'include', signal: abortSignal || undefined });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return new Uint8Array(await res.arrayBuffer());
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        last = err;
        if (attempt < 2) await sleep(600 * (attempt + 1));
      }
    }
    throw last;
  }

  function ffmpegAvailable() {
    return !!(root.FFmpegHelper && typeof root.FFmpegHelper.mux === 'function');
  }

  function requireFfmpeg() {
    if (!ffmpegAvailable()) throw new Error('ffmpeg non disponibile: impossibile unire audio e video');
    return root.FFmpegHelper;
  }

  /* ------------------------------------------------------------------ */
  /* HLS                                                                 */
  /* ------------------------------------------------------------------ */

  const hlsLines = (text) => String(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  function parseAttributeList(text) {
    const out = {};
    const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
    let match;
    while ((match = re.exec(String(text || '')))) {
      let value = match[2].trim();
      if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
      out[match[1].toUpperCase()] = value;
    }
    return out;
  }

  function parseHlsVariants(text) {
    const lines = hlsLines(text);
    const variants = [];
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
      const attrs = parseAttributeList(lines[i].slice('#EXT-X-STREAM-INF:'.length));
      const res = /(\d+)x(\d+)/.exec(attrs.RESOLUTION || '');
      let j = i + 1;
      while (j < lines.length && lines[j].startsWith('#')) j++;
      if (j >= lines.length) continue;
      variants.push({
        url: lines[j],
        bandwidth: Number(attrs.BANDWIDTH) || 0,
        height: res ? Number(res[2]) : 0,
        audioGroup: attrs.AUDIO || ''
      });
    }
    return variants;
  }

  function parseHlsAudioRefs(text) {
    const refs = [];
    for (const line of hlsLines(text)) {
      if (!line.startsWith('#EXT-X-MEDIA:')) continue;
      const attrs = parseAttributeList(line.slice('#EXT-X-MEDIA:'.length));
      if (String(attrs.TYPE || '').toUpperCase() !== 'AUDIO' || !attrs.URI) continue;
      refs.push({
        uri: attrs.URI,
        groupId: attrs['GROUP-ID'] || '',
        name: attrs.NAME || '',
        language: attrs.LANGUAGE || '',
        isDefault: String(attrs.DEFAULT || '').toUpperCase() === 'YES',
        channels: attrs.CHANNELS || ''
      });
    }
    return refs;
  }

  function guessMediaExt(plan, urls) {
    if (plan.init) return 'mp4';
    const first = String((urls && urls[0]) || '').toLowerCase().split('?')[0];
    if (first.endsWith('.aac')) return 'aac';
    if (first.endsWith('.m4a')) return 'm4a';
    if (first.endsWith('.mp3')) return 'mp3';
    if (first.endsWith('.webm')) return 'webm';
    if (first.endsWith('.mp4') || first.endsWith('.m4s')) return 'mp4';
    return 'ts';
  }

  function parseIv(value) {
    if (!value) return null;
    const hex = String(value).replace(/^0x/i, '');
    if (!/^[0-9a-f]{32}$/i.test(hex)) return null;
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  }

  function parseHlsMedia(text, base) {
    const lines = hlsLines(text);
    let currentKey = null;
    let mediaSequence = 0;
    let init = null;
    let pendingRange = null;
    const segments = [];
    for (const line of lines) {
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = Number(line.split(':')[1]) || 0;
        continue;
      }
      if (line.startsWith('#EXT-X-KEY:')) {
        const attrs = parseAttributeList(line.slice('#EXT-X-KEY:'.length));
        const method = String(attrs.METHOD || '').toUpperCase();
        if (method === 'NONE') { currentKey = null; continue; }
        if (method !== 'AES-128') {
          const err = new Error('Stream HLS protetto da DRM (SAMPLE-AES/Widevine): download non supportato');
          err.code = 'DRM';
          throw err;
        }
        currentKey = {
          uri: attrs.URI ? resolveUrl(attrs.URI, base) : (currentKey ? currentKey.uri : ''),
          iv: parseIv(attrs.IV)
        };
        if (!currentKey.uri) throw new Error('Chiave AES-128 HLS senza URI');
        continue;
      }
      if (line.startsWith('#EXT-X-MAP:')) {
        const uri = /URI="([^"]+)"/.exec(line);
        if (uri) init = uri[1];
        continue;
      }
      if (line.startsWith('#EXT-X-BYTERANGE:')) {
        const m = /^#EXT-X-BYTERANGE:(\d+)(?:@(\d+))?/i.exec(line);
        pendingRange = m ? { length: Number(m[1]), offset: m[2] != null ? Number(m[2]) : null } : null;
        continue;
      }
      if (line.startsWith('#')) continue;
      let range = null;
      if (pendingRange) {
        let offset = pendingRange.offset;
        if (offset == null) {
          const prev = segments[segments.length - 1];
          offset = prev && prev.url === line && prev.range ? prev.range.offset + prev.range.length : 0;
        }
        range = { offset, length: pendingRange.length };
        pendingRange = null;
      }
      segments.push({ url: line, range, key: currentKey, sequence: mediaSequence + segments.length });
    }
    if (!segments.length) throw new Error('Playlist HLS senza segmenti (live non ancora avviato?)');
    for (const seg of segments) seg.url = resolveUrl(seg.url, base);
    if (init) init = resolveUrl(init, base);
    return { init, segments, fmp4: !!init };
  }

  function hlsPlan(media, mime) {
    return {
      init: media.init,
      segments: media.segments,
      ext: guessMediaExt(media, media.segments.map((seg) => seg.url)),
      mime: mime || (media.fmp4 ? 'video/mp4' : 'video/mp2t')
    };
  }

  async function prepareHls(text, base, headers, report, depth) {
    if (depth > 3) throw new Error('Playlist HLS annidata troppo in profondità');

    if (/#EXT-X-STREAM-INF:/i.test(text)) {
      const variants = parseHlsVariants(text).map((variant) => ({
        ...variant,
        url: resolveUrl(variant.url, base)
      }));
      variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
      if (variants.length) {
        const best = variants[0];
        report({
          phase: 'manifest',
          message: 'Qualità scelta: ' + (best.height ? best.height + 'p' : Math.round(best.bandwidth / 1000) + ' kbps')
        });
        const next = await fetchText(best.url, headers);
        const media = parseHlsMedia(next.text, next.finalUrl);
        const plan = hlsPlan(media, null);

        if (best.audioGroup) {
          const refs = parseHlsAudioRefs(text)
            .filter((ref) => !ref.groupId || ref.groupId === best.audioGroup)
            .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
          if (refs.length) {
            const audioRes = await fetchText(resolveUrl(refs[0].uri, base), headers);
            const audioMedia = parseHlsMedia(audioRes.text, audioRes.finalUrl);
            plan.audio = hlsPlan(audioMedia, 'audio/mp4');
            report({ phase: 'manifest', message: 'Traccia audio separata: ' + (refs[0].name || refs[0].language || 'audio') });
          }
        }
        return plan;
      }
    }

    if (!/#EXTINF/i.test(text)) {
      const audio = parseHlsAudioRefs(text);
      if (audio.length) {
        const next = await fetchText(resolveUrl(audio[0].uri, base), headers);
        return prepareHls(next.text, next.finalUrl, headers, report, depth + 1);
      }
    }

    return hlsPlan(parseHlsMedia(text, base), null);
  }

  /* ------------------------------------------------------------------ */
  /* DASH                                                                */
  /* ------------------------------------------------------------------ */

  const attr = (el, name) => (el ? el.getAttribute(name) : null);

  function num(el, name) {
    const value = Number(attr(el, name));
    return Number.isFinite(value) ? value : 0;
  }

  function child(el, name) {
    if (!el) return null;
    for (let node = el.firstElementChild; node; node = node.nextElementSibling) {
      if (node.localName === name) return node;
    }
    return null;
  }

  function children(el, name) {
    const out = [];
    if (!el) return out;
    for (let node = el.firstElementChild; node; node = node.nextElementSibling) {
      if (node.localName === name) out.push(node);
    }
    return out;
  }

  const all = (el, name) => (el ? Array.from(el.getElementsByTagNameNS('*', name)) : []);

  function parseIsoDuration(value) {
    const m = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(String(value || '').trim());
    if (!m) return 0;
    return (+m[1] || 0) * 31536000 + (+m[2] || 0) * 2592000 + (+m[3] || 0) * 86400 +
      (+m[4] || 0) * 3600 + (+m[5] || 0) * 60 + (+m[6] || 0);
  }

  function fillTemplate(template, vars) {
    return String(template || '').replace(/\$(RepresentationID|Number|Time|Bandwidth)(?:%0(\d+)d)?\$/g, (match, name, width) => {
      const value = vars[name];
      if (value == null) return match;
      if (width && name !== 'RepresentationID') return String(value).padStart(Number(width), '0');
      return String(value);
    });
  }

  function baseUrlOf(el, manifestUrl) {
    const chain = [];
    for (let node = el; node; node = node.parentElement) {
      const base = child(node, 'BaseURL');
      if (base) {
        const text = (base.textContent || '').trim();
        if (text) chain.unshift(text);
      }
    }
    let out = manifestUrl;
    for (const part of chain) out = resolveUrl(part, out);
    return out;
  }

  function setKind(set) {
    const declared = attr(set, 'contentType') + ' ' + attr(set, 'mimeType');
    if (/video/i.test(declared)) return 'video';
    if (/audio/i.test(declared)) return 'audio';
    for (const rep of children(set, 'Representation')) {
      const mime = (attr(rep, 'mimeType') || '') + ' ' + (attr(rep, 'contentType') || '');
      if (/video/i.test(mime)) return 'video';
      if (/audio/i.test(mime)) return 'audio';
    }
    return null;
  }

  function repValue(rep, name) {
    const value = Number(attr(rep, name));
    return Number.isFinite(value) ? value : 0;
  }

  function extFromMime(mime, audioOnly) {
    const m = String(mime || '').toLowerCase();
    if (/webm/.test(m)) return audioOnly ? 'weba' : 'webm';
    if (/mp4|iso\.segment/.test(m)) return audioOnly ? 'm4a' : 'mp4';
    if (/audio\/mpeg/.test(m)) return 'mp3';
    return audioOnly ? 'm4a' : 'mp4';
  }

  function buildDashPlan(rep, set, period, mpd, manifestUrl, audioOnly) {
    const mime = attr(rep, 'mimeType') || attr(set, 'mimeType') || (audioOnly ? 'audio/mp4' : 'video/mp4');
    const ext = extFromMime(mime, audioOnly);
    const base = baseUrlOf(rep, manifestUrl);
    const template = child(rep, 'SegmentTemplate') || child(set, 'SegmentTemplate') || child(period, 'SegmentTemplate');
    const list = child(rep, 'SegmentList') || child(set, 'SegmentList');
    const duration = parseIsoDuration(attr(period, 'duration') || attr(mpd, 'mediaPresentationDuration'));

    if (!template && !list && base !== manifestUrl) {
      return { directUrl: base, ext, mime };
    }
    if (!template && !list) {
      throw new Error('Manifest DASH senza SegmentTemplate/SegmentList/BaseURL: non supportato');
    }

    let init = null;
    const segments = [];
    if (template) {
      const timescale = num(template, 'timescale') || 1;
      const startNumber = num(template, 'startNumber') || 1;
      const pto = num(template, 'presentationTimeOffset');
      const vars = {
        RepresentationID: attr(rep, 'id') || '',
        Bandwidth: repValue(rep, 'bandwidth')
      };
      const initialization = attr(template, 'initialization');
      if (initialization) init = resolveUrl(fillTemplate(initialization, vars), base);
      const media = attr(template, 'media');
      if (!media) throw new Error('SegmentTemplate DASH senza attributo media');

      const timeline = child(template, 'SegmentTimeline');
      if (timeline) {
        let time = 0;
        for (const s of children(timeline, 'S')) {
          if (attr(s, 't') != null) time = num(s, 't');
          const step = num(s, 'd');
          const repeat = attr(s, 'r') != null ? num(s, 'r') : 0;
          if (!step) continue;
          if (repeat === -1) {
            if (!duration) throw new Error('SegmentTimeline DASH con r=-1 ma durata ignota');
            const end = pto + duration * timescale;
            while (time < end) {
              segments.push({ url: fillTemplate(media, { ...vars, Number: startNumber + segments.length, Time: time }), range: null });
              time += step;
              if (segments.length > MAX_SEGMENTS) throw new Error('Troppi segmenti DASH');
            }
          } else {
            for (let i = 0; i <= repeat; i++) {
              segments.push({ url: fillTemplate(media, { ...vars, Number: startNumber + segments.length, Time: time }), range: null });
              time += step;
              if (segments.length > MAX_SEGMENTS) throw new Error('Troppi segmenti DASH');
            }
          }
        }
      } else {
        const step = num(template, 'duration');
        if (!step || !duration) throw new Error('Durata DASH sconosciuta: segmenti non calcolabili');
        const count = Math.ceil((duration * timescale) / step);
        if (count > MAX_SEGMENTS) throw new Error('Troppi segmenti DASH');
        for (let i = 0; i < count; i++) {
          segments.push({
            url: fillTemplate(media, { ...vars, Number: startNumber + i, Time: pto + i * step }),
            range: null
          });
        }
      }
    } else {
      const initialization = attr(list, 'initialization');
      if (initialization) init = resolveUrl(initialization, base);
      for (const item of children(list, 'SegmentURL')) {
        const media = attr(item, 'media');
        if (media) segments.push({ url: resolveUrl(media, base), range: null });
      }
    }

    if (!segments.length) throw new Error('Nessun segmento DASH trovato');
    for (const seg of segments) seg.url = resolveUrl(seg.url, base);
    return { init, segments, ext, mime };
  }

  async function prepareDash(text, manifestUrl, headers, report) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const mpd = doc.documentElement;
    if (!mpd || mpd.localName !== 'MPD' || all(doc, 'parsererror').length) {
      throw new Error('Manifest DASH non valido');
    }
    if (all(mpd, 'ContentProtection').length) throw new Error('Stream DASH protetto da DRM: download non supportato');

    const period = all(mpd, 'Period')[0];
    if (!period) throw new Error('Manifest DASH senza Period');

    const sets = all(period, 'AdaptationSet');
    const videoSets = sets.filter((set) => setKind(set) === 'video');
    const audioSets = sets.filter((set) => setKind(set) === 'audio');
    if (!videoSets.length && !audioSets.length) throw new Error('Nessuna traccia audio/video nel manifest DASH');
    const audioOnly = !videoSets.length;

    const bestRepOf = (chosenSets) => {
      let best = null;
      for (const set of chosenSets) {
        for (const rep of children(set, 'Representation')) {
          const score = repValue(rep, 'height') * 1e6 + repValue(rep, 'width') * 1e3 + repValue(rep, 'bandwidth');
          if (!best || score > best.score) best = { set, rep, score };
        }
      }
      return best;
    };

    const videoBest = audioOnly ? null : bestRepOf(videoSets);
    if (!audioOnly && !videoBest) throw new Error('Manifest DASH senza Representation video');
    const audioBest = bestRepOf(audioSets);

    let plan;
    if (videoBest) {
      plan = buildDashPlan(videoBest.rep, videoBest.set, period, mpd, manifestUrl, false);
      if (plan.segments) report({ phase: 'manifest', message: plan.segments.length + ' segmenti video' });
    } else {
      plan = buildDashPlan(audioBest.rep, audioBest.set, period, mpd, manifestUrl, true);
      if (plan.segments) report({ phase: 'manifest', message: plan.segments.length + ' segmenti audio' });
      return plan;
    }
    if (audioBest) {
      const audioPlan = buildDashPlan(audioBest.rep, audioBest.set, period, mpd, manifestUrl, true);
      plan.audio = audioPlan;
      report({ phase: 'manifest', message: 'Traccia audio separata trovata' });
    }
    return plan;
  }

  /* ------------------------------------------------------------------ */
  /* download + assemblaggio                                             */
  /* ------------------------------------------------------------------ */

  function sequenceIv(sequence) {
    const iv = new Uint8Array(16);
    new DataView(iv.buffer).setUint32(12, Number(sequence) >>> 0, false);
    return iv;
  }

  async function downloadAll(plan, headers, report, label) {
    const total = plan.segments.length + (plan.init ? 1 : 0);
    let done = 0;
    let bytes = 0;
    let failure = null;
    let initData = null;
    const parts = new Array(plan.segments.length);
    const keys = new Map();
    report({ phase: 'download', message: label ? 'Download ' + label + '…' : 'Download segmenti…' });

    async function decrypt(data, segment) {
      if (!segment || !segment.key) return data;
      let key = keys.get(segment.key.uri);
      if (!key) {
        const raw = await fetchBuffer(segment.key.uri, headers);
        if (raw.length !== 16) throw new Error('Chiave AES-128 HLS non valida');
        key = await crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
        keys.set(segment.key.uri, key);
      }
      const iv = segment.key.iv || sequenceIv(segment.sequence || 0);
      try {
        return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, data));
      } catch (_) {
        throw new Error('Decifratura AES-128 fallita: chiave o IV non validi');
      }
    }

    if (plan.init) {
      initData = await fetchBuffer(plan.init, headers);
      bytes += initData.length;
      done++;
      report({ phase: 'download', done, total, bytes });
    }

    let next = 0;
    async function worker() {
      while (!failure && next < plan.segments.length) {
        const index = next++;
        const seg = plan.segments[index];
        try {
          const range = seg.range
            ? 'bytes=' + seg.range.offset + '-' + (seg.range.offset + seg.range.length - 1)
            : null;
          let data = await fetchBuffer(seg.url, headers, range);
          data = await decrypt(data, seg);
          bytes += data.length;
          parts[index] = data;
          done++;
          report({ phase: 'download', done, total, bytes });
        } catch (err) {
          failure = failure || err;
          throw err;
        }
      }
    }

    const workers = [];
    const count = Math.min(CONCURRENCY, plan.segments.length);
    for (let i = 0; i < count; i++) workers.push(worker());
    try {
      await Promise.all(workers);
    } catch (err) {
      throw failure || err;
    }

    if (parts.some((part) => !part)) throw new Error('Download HLS/DASH incompleto');
    const pieces = [];
    if (initData) pieces.push(initData);
    for (const part of parts) pieces.push(part);

    const size = pieces.reduce((sum, piece) => sum + piece.length, 0);
    const data = new Uint8Array(size);
    let offset = 0;
    for (const piece of pieces) {
      data.set(piece, offset);
      offset += piece.length;
    }
    return data;
  }

  function outputExtension(plan, audioPlan) {
    const videoExt = String(plan.ext || '').toLowerCase();
    const audioExt = String(audioPlan.ext || '').toLowerCase();
    const webm = (ext) => ext === 'webm' || ext === 'weba';
    if (webm(videoExt) && webm(audioExt)) return 'webm';
    if (webm(videoExt) || webm(audioExt)) return 'mkv';
    return 'mp4';
  }

  function mimeForExt(ext) {
    if (ext === 'mp4') return 'video/mp4';
    if (ext === 'webm') return 'video/webm';
    if (ext === 'mkv') return 'video/x-matroska';
    if (ext === 'ts') return 'video/mp2t';
    return 'application/octet-stream';
  }

  async function mergeWithFfmpeg(videoData, videoExt, audioData, audioExt, outExt, report) {
    checkAborted();
    const helper = requireFfmpeg();
    report({ phase: 'ffmpeg', message: 'Unione audio/video con ffmpeg…' });
    const output = await helper.mux(videoData, videoExt, audioData, audioExt, outExt, report);
    return output;
  }

  async function prepareManifest(url, headers, report) {
    const first = await fetchText(url, headers);
    return /<MPD[\s>]/i.test(first.text)
      ? prepareDash(first.text, first.finalUrl, headers, report)
      : prepareHls(first.text, first.finalUrl, headers, report, 0);
  }

  async function planData(plan, headers, report, label) {
    if (plan.directUrl) {
      report({ phase: 'download', message: 'Download ' + label + '…' });
      return fetchBuffer(plan.directUrl, headers);
    }
    return downloadAll(plan, headers, report, label);
  }

  async function mergeManifests(payload, onProgress) {
    const report = typeof onProgress === 'function' ? onProgress : () => {};
    const title = payload.title || 'video';
    if (!payload.video || !payload.video.url || !payload.audio || !payload.audio.url) {
      throw new Error('Servono un manifest video e uno audio');
    }
    const videoHeaders = payload.video.headers || {};
    const audioHeaders = payload.audio.headers || {};
    report({ phase: 'manifest', message: 'Analisi manifest video e audio…' });

    const [videoPlan, audioPlan] = await Promise.all([
      prepareManifest(payload.video.url, videoHeaders, report),
      prepareManifest(payload.audio.url, audioHeaders, report)
    ]);

    report({ phase: 'download', message: 'Download simultaneo video+audio…', done: 0, total: 2 });
    const [videoData, audioData] = await Promise.all([
      planData(videoPlan, videoHeaders, report, 'video'),
      planData(audioPlan, audioHeaders, report, 'audio')
    ]);

    const outExt = outputExtension(videoPlan, audioPlan);
    const output = await mergeWithFfmpeg(videoData, videoPlan.ext, audioData, audioPlan.ext, outExt, report);
    return {
      blob: new Blob([output], { type: mimeForExt(outExt) }),
      filename: sanitizeFilename(title, 'video') + '.' + outExt
    };
  }

  async function assemble(payload, onProgress) {
    const report = typeof onProgress === 'function' ? onProgress : () => {};
    const headers = payload.headers || {};
    const title = payload.title || payload.label || 'video';

    report({ phase: 'manifest', message: 'Analisi del manifest' });
    const plan = await prepareManifest(payload.url, headers, report);

    const audioPlan = plan.audio || null;

    if (plan.directUrl && !audioPlan) {
      return { directUrl: plan.directUrl, filename: filenameFor(plan.directUrl, title, plan.ext) };
    }

    let videoData;
    if (plan.directUrl) {
      report({ phase: 'download', message: 'Download video…', done: 0, total: 2 });
      videoData = await fetchBuffer(plan.directUrl, headers);
      report({ phase: 'download', done: 1, total: 2, bytes: videoData.length });
    } else {
      videoData = await downloadAll(plan, headers, report, audioPlan ? 'video' : null);
    }

    if (audioPlan) {
      let audioData;
      if (audioPlan.directUrl) {
        report({ phase: 'download', message: 'Download audio…' });
        audioData = await fetchBuffer(audioPlan.directUrl, headers);
      } else {
        audioData = await downloadAll(audioPlan, headers, report, 'audio');
      }
      const outExt = outputExtension(plan, audioPlan);
      const output = await mergeWithFfmpeg(videoData, plan.ext, audioData, audioPlan.ext, outExt, report);
      return {
        blob: new Blob([output], { type: mimeForExt(outExt) }),
        filename: sanitizeFilename(title, 'video') + '.' + outExt
      };
    }

    if (String(plan.ext).toLowerCase() === 'ts' && ffmpegAvailable()) {
      try {
        const output = await root.FFmpegHelper.remux(videoData, 'ts', 'mp4', report);
        return {
          blob: new Blob([output], { type: 'video/mp4' }),
          filename: sanitizeFilename(title, 'video') + '.mp4'
        };
      } catch (err) {
        report({ phase: 'saving', message: 'ffmpeg non riuscito: salvo il file .ts' });
      }
    }

    return {
      blob: new Blob([videoData], { type: mimeForExt(plan.ext) }),
      filename: sanitizeFilename(title, 'video') + '.' + plan.ext
    };
  }

  async function mergeUrls(payload, onProgress) {
    const report = typeof onProgress === 'function' ? onProgress : () => {};
    const media = Array.isArray(payload.media) ? payload.media : [];
    if (media.length < 2) throw new Error('Servono due tracce da unire');
    const inputs = [];
    let total = 0;
    for (let i = 0; i < media.length; i++) {
      report({
        phase: 'download',
        message: 'Download ' + (media[i].label || ('traccia ' + (i + 1))) + '…',
        done: i,
        total: media.length
      });
      const data = await fetchBuffer(media[i].url, media[i].headers);
      total += data.length;
      inputs.push({ data, ext: media[i].ext || 'bin' });
      report({ phase: 'download', done: i + 1, total: media.length, bytes: total });
    }
    const outExt = payload.outputExt || 'mp4';
    const output = await mergeWithFfmpeg(inputs[0].data, inputs[0].ext, inputs[1].data, inputs[1].ext, outExt, report);
    const title = payload.title || 'video';
    return {
      blob: new Blob([output], { type: mimeForExt(outExt) }),
      filename: sanitizeFilename(title, 'video') + '.' + outExt
    };
  }

  const api = {
    assemble,
    mergeUrls,
    mergeManifests,
    setAbortSignal,
    sanitizeFilename,
    filenameFor,
    parseIsoDuration,
    fillTemplate,
    parseAttributeList,
    parseHlsVariants,
    parseHlsAudioRefs,
    parseHlsMedia
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.StreamAssembler = api;
})(typeof self !== 'undefined' ? self : globalThis);