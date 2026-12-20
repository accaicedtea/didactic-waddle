/**
 * StreamTube – pagina impostazioni: sito preferito e apertura all'avvio.
 */
'use strict';

const form = document.getElementById('form');
const urlInput = document.getElementById('site-url');
const startupInput = document.getElementById('open-startup');
const folderInput = document.getElementById('download-folder');
const saveAsInput = document.getElementById('ask-saveas');
const statusEl = document.getElementById('status');
const versionEl = document.getElementById('version');

function setStatus(message, isError) {
  statusEl.textContent = message || '';
  statusEl.className = isError ? 'error' : '';
}

function readValues() {
  const raw = urlInput.value.trim();
  const siteUrl = raw ? StreamTubeSite.normalize(raw) : '';
  if (raw && !siteUrl) {
    setStatus('URL non valido: usa http:// o https://', true);
    return null;
  }
  return {
    siteUrl,
    openOnStartup: startupInput.checked,
    downloadSubfolder: StreamTubeSite.normalizeSubfolder(folderInput.value),
    askSaveAs: saveAsInput.checked
  };
}

function fill(values) {
  urlInput.value = values.siteUrl || '';
  startupInput.checked = !!values.openOnStartup;
  folderInput.value = values.downloadSubfolder || '';
  saveAsInput.checked = !!values.askSaveAs;
}

function load() {
  versionEl.textContent = chrome.runtime.getManifest().version;
  StreamTubeSite.get((settings) => fill(settings));
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const values = readValues();
  if (!values) return;
  StreamTubeSite.set(values, (clean) => {
    fill(clean);
    setStatus('Impostazioni salvate.');
  });
});

document.getElementById('btn-open').addEventListener('click', () => {
  const values = readValues();
  if (!values) return;
  if (!values.siteUrl) {
    setStatus('Inserisci un URL da aprire.', true);
    return;
  }
  try {
    chrome.tabs.create({ url: values.siteUrl }, () => {
      if (chrome.runtime.lastError) setStatus(chrome.runtime.lastError.message, true);
      else setStatus('Sito aperto.');
    });
  } catch (err) {
    setStatus(String(err && err.message || err), true);
  }
});

document.getElementById('btn-reset').addEventListener('click', () => {
  urlInput.value = StreamTubeSite.DEFAULT_SITE;
  startupInput.checked = false;
  folderInput.value = '';
  saveAsInput.checked = false;
  setStatus('Valori predefiniti: premi Salva per applicarli.');
});

document.getElementById('btn-folder').addEventListener('click', () => {
  try {
    chrome.downloads.showDefaultFolder();
    setStatus('Cartella download aperta.');
  } catch (err) {
    setStatus(String(err && err.message || err), true);
  }
});

load();