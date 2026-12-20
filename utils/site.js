/**
 * StreamTube – sito preferito e impostazioni condivise.
 * Caricato da popup, pagina impostazioni e background.
 * Il build può sostituire DEFAULT_SITE con la variabile STREAMTUBE_SITE_URL.
 */
(function (root) {
  'use strict';

  const DEFAULT_SITE = '';
  const DEFAULTS = { siteUrl: DEFAULT_SITE, openOnStartup: false, downloadSubfolder: '', askSaveAs: false };

  function normalize(value) {
    let raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = 'https://' + raw;
    try {
      const url = new URL(raw);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
      return url.href;
    } catch (_) {
      return '';
    }
  }

  function normalizeSubfolder(value) {
    return String(value == null ? '' : value)
      .replace(/\\/g, '/')
      .split('/')
      .map((segment) => segment.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim())
      .filter((segment) => segment && segment !== '.' && segment !== '..')
      .join('/')
      .slice(0, 120);
  }

  function defaults() {
    return { siteUrl: normalize(DEFAULT_SITE) || '', openOnStartup: false, downloadSubfolder: '', askSaveAs: false };
  }

  function get(callback) {
    const done = typeof callback === 'function' ? callback : () => {};
    try {
      chrome.storage.sync.get(DEFAULTS, (stored) => {
        void chrome.runtime.lastError;
        done({
          siteUrl: normalize(stored && stored.siteUrl) || normalize(DEFAULT_SITE) || '',
          openOnStartup: !!(stored && stored.openOnStartup),
          downloadSubfolder: normalizeSubfolder(stored && stored.downloadSubfolder),
          askSaveAs: !!(stored && stored.askSaveAs)
        });
      });
    } catch (_) {
      done(defaults());
    }
  }

  function set(values, callback) {
    const clean = {
      siteUrl: normalize(values && values.siteUrl) || normalize(DEFAULT_SITE) || '',
      openOnStartup: !!(values && values.openOnStartup),
      downloadSubfolder: normalizeSubfolder(values && values.downloadSubfolder),
      askSaveAs: !!(values && values.askSaveAs)
    };
    const done = () => { if (typeof callback === 'function') callback(clean); };
    try {
      chrome.storage.sync.set(clean, () => { void chrome.runtime.lastError; done(); });
      return clean;
    } catch (_) {}
    try {
      chrome.storage.local.set(clean, done);
    } catch (_) {
      done();
    }
    return clean;
  }

  root.StreamTubeSite = { DEFAULT_SITE, DEFAULTS, normalize, normalizeSubfolder, get, set };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.StreamTubeSite;
})(typeof self !== 'undefined' ? self : globalThis);