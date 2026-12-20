/**
 * StreamTube – bridge: MAIN world <-> background, più rilevamento della pagina
 * (serie TV, stagione, episodio, pulsante "prossimo episodio").
 */
(() => {
  'use strict';
  if (window.__streamTubeBridge) return;
  window.__streamTubeBridge = true;

  const FLAG = '__streamtube';
  const NEXT_RE = /(next\s*(episode|ep)|episodio\s*(successivo|seguente|prossimo)|prossimo\s*episodio|ep\.?\s*(successivo|seguente))/i;

  function send(msg) {
    try {
      const p = chrome.runtime.sendMessage(msg);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) {}
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data[FLAG] !== true || data.type !== 'event') return;
    send({ type: 'SNIFFER_EVENT', payload: data.payload });
  });

  /* ------------------------------------------------------------------ */
  /* pagina: serie / stagione / episodio / prossimo episodio             */
  /* ------------------------------------------------------------------ */

  const clean = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();

  function isVisible(el) {
    try {
      if (!el || !el.isConnected) return false;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch (_) {
      return false;
    }
  }

  function findNextControl() {
    const specific = Array.from(document.querySelectorAll(
      '[class*="next-episode" i], [class*="next_episode" i], [class*="nextEpisode" i]'
    ));
    const generic = Array.from(document.querySelectorAll('a, button, [role="button"], [aria-label], [title]'));
    const elements = Array.from(new Set(specific.concat(generic)));
    const matches = [];

    for (const el of elements) {
      if (!el || !el.isConnected) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const text = clean([
        el.innerText,
        el.getAttribute('aria-label'),
        el.getAttribute('title'),
        el.getAttribute('data-title'),
        el.getAttribute('data-testid')
      ].filter(Boolean).join(' '));
      const hint = clean([
        el.getAttribute('class'),
        el.id,
        el.getAttribute('data-testid'),
        el.getAttribute('data-action')
      ].filter(Boolean).join(' '));
      const isSpecific = specific.includes(el);
      const byText = !!text && NEXT_RE.test(text);
      const byHint = /next[\s_-]?episode|episode[\s_-]?next/i.test(hint);
      if (!byText && !byHint && !isSpecific) continue;
      if (/\b(prev|previous|precedente|indietro)\b/i.test(text)) continue;

      const visible = isVisible(el);
      if (!visible && !isSpecific) continue;

      let href = '';
      if (el.tagName === 'A' && el.href) href = el.href;
      if (href && (/^javascript:/i.test(href) || href.split('#')[0] === location.href.split('#')[0])) href = '';
      matches.push({ el, href, text: text || hint, visible });
    }

    const visibleAnchor = matches.find((match) => match.visible && match.href);
    const visibleControl = matches.find((match) => match.visible);
    const fallback = matches.find((match) => match.text || match.href);
    const chosen = visibleAnchor || visibleControl || fallback || null;
    if (!chosen) return null;
    return { el: chosen.el, href: chosen.href, text: chosen.text, click: !chosen.href };
  }
  // Il player SPA cambia URL senza ricaricare la pagina: avvisa il background.
  function watchSpaUrl() {
    if (window !== window.top) return;
    let current = location.href;
    setInterval(() => {
      if (location.href === current) return;
      current = location.href;
      send({ type: 'PAGE_CHANGED', url: current });
    }, 500);
  }

  function parseMarker(source) {
    let m = /\bS(\d{1,3})\s*[ ._:-]*\s*E(\d{1,4})\b/i.exec(source);
    if (m) return { season: Number(m[1]), episode: Number(m[2]), index: m.index, length: m[0].length };
    m = /\b(\d{1,2})x(\d{1,3})\b/i.exec(source);
    if (m) return { season: Number(m[1]), episode: Number(m[2]), index: m.index, length: m[0].length };
    const sm = /stagione\s*(\d{1,3})/i.exec(source);
    const em = /episodio\s*(\d{1,4})/i.exec(source);
    if (sm || em) {
      const index = Math.min(sm ? sm.index : Infinity, em ? em.index : Infinity);
      const end = Math.max(sm ? sm.index + sm[0].length : 0, em ? em.index + em[0].length : 0);
      return {
        season: sm ? Number(sm[1]) : 0,
        episode: em ? Number(em[1]) : 0,
        index,
        length: end - index
      };
    }
    return null;
  }

  function parseMarkerUrl(url) {
    const patterns = [
      /\/season\/(\d+)\/episode\/(\d+)/i,
      /\/stagione\/(\d+)\/episodio\/(\d+)/i,
      /[?&]season=(\d+)[^#]*[?&]episode=(\d+)/i,
      /[?&]stagione=(\d+)[^#]*[?&]episodio=(\d+)/i,
      /\/(\d{1,2})x(\d{1,3})(?:[/?#]|$)/i
    ];
    for (const re of patterns) {
      const m = re.exec(url);
      if (m) return { season: Number(m[1]), episode: Number(m[2]) };
    }
    return null;
  }

  function pageMeta() {
    const control = findNextControl();
    const next = control ? { href: control.href || '', click: !control.href, text: control.text.slice(0, 80) } : null;
    const url = location.href;
    const title = clean(document.title);
    const og = clean(document.querySelector('meta[property="og:title"]')?.content);
    const h1 = clean(document.querySelector('h1')?.innerText);
    const sources = [og, title, h1].filter(Boolean);

    let marker = null;
    let markerSource = '';
    for (const source of sources) {
      marker = parseMarker(source);
      if (marker) { markerSource = source; break; }
    }

    const urlMarker = parseMarkerUrl(url);
    const season = (marker ? marker.season : 0) || (urlMarker ? urlMarker.season : 0);
    const episode = (marker ? marker.episode : 0) || (urlMarker ? urlMarker.episode : 0);

    let series = '';
    let episodeTitle = '';
    const base = markerSource || title || h1 || '';
    if (marker) {
      series = clean(base.slice(0, marker.index).replace(/[\s|·•:–—-]+$/, ''));
      episodeTitle = clean(base.slice(marker.index + marker.length).replace(/^[\s|·•:–—-]+/, ''));
      episodeTitle = clean(episodeTitle.replace(/\s*\|\s*[^|]{1,40}$/, ''));
    } else {
      series = clean((og || h1 || title).replace(/\s*\|\s*[^|]{1,40}$/, ''));
    }
    series = clean(series.replace(/^(watch|guarda|streaming)\s+/i, '').replace(/\s*\|\s*[^|]{1,40}$/, ''));
    if (!episodeTitle && h1 && h1 !== series && !parseMarker(h1)) episodeTitle = h1;

    return {
      url,
      title,
      series: series || 'Serie TV',
      season,
      episode,
      episodeTitle,
      next
    };
  }

  function prepareEpisode() {
    try {
      document.querySelectorAll('video').forEach((video) => {
        try {
          video.muted = true;
          const playing = video.play();
          if (playing && typeof playing.catch === 'function') playing.catch(() => {});
        } catch (_) {}
      });
      const buttons = Array.from(document.querySelectorAll('button, a, [role="button"]'));
      for (const el of buttons) {
        if (!isVisible(el)) continue;
        const text = clean([el.innerText, el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' '));
        if (/^(play|riproduci|guarda|guarda ora|riproduci ora)$/i.test(text)) {
          try { el.click(); } catch (_) {}
          break;
        }
      }
    } catch (_) {}
    return { ok: true };
  }

  function clickNext() {
    const control = findNextControl();
    if (!control) return { ok: false, error: 'Pulsante episodio successivo non trovato' };
    const before = location.href;
    try {
      control.el.click();
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
    let tries = 0;
    const timer = setInterval(() => {
      tries++;
      if (location.href !== before) {
        clearInterval(timer);
        send({ type: 'PAGE_CHANGED', url: location.href });
      } else if (tries >= 20) {
        clearInterval(timer);
        send({ type: 'PAGE_CHANGED', url: location.href });
      }
    }, 400);
    return { ok: true };
  }

  watchSpaUrl();

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return false;
    if (msg.type === 'GET_PAGE_META') {
      if (window !== window.top) return false;
      try {
        sendResponse({ ok: true, meta: pageMeta() });
      } catch (err) {
        sendResponse({ ok: false, error: String(err && err.message || err) });
      }
      return false;
    }
    if (msg.type === 'PREPARE_EPISODE') {
      sendResponse(prepareEpisode());
      return false;
    }
    if (msg.type === 'FRAME_INFO') {
      // Risponde sempre: serve a sapere se lo script gira nel frame e cosa vede.
      const control = findNextControl();
      sendResponse({
        ok: true,
        url: location.href,
        hasNext: !!control,
        next: control ? { href: control.href || '', click: !control.href, text: control.text.slice(0, 80) } : null
      });
      return false;
    }
    if (msg.type === 'ADVANCE_MESSAGE') {
      // Stesso segnale che manda il pulsante del player quando è in un iframe.
      if (window !== window.top) return false;
      try { window.postMessage('NEXT_EPISODE', '*'); } catch (_) { return false; }
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'HAS_NEXT') {
      // Risponde solo il frame che ha davvero il controllo (il player può stare in un iframe).
      const control = findNextControl();
      if (!control) return false;
      sendResponse({
        ok: true,
        next: { href: control.href || '', click: !control.href, text: control.text.slice(0, 80) }
      });
      return false;
    }
    if (msg.type === 'CLICK_NEXT') {
      const control = findNextControl();
      if (!control) return false;
      try {
        sendResponse(clickNext());
      } catch (err) {
        sendResponse({ ok: false, error: String(err && err.message || err) });
      }
      return false;
    }
    return false;
  });
})();