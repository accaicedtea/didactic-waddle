/**
 * StreamTube – pagina worker di elaborazione.
 * Chrome/Brave: offscreen document. Firefox: tab in background aperta dal background.
 * Scarica, assembla e unisce con ffmpeg; restituisce al background un blob URL da salvare.
 */
'use strict';

let queue = Promise.resolve();
let current = null;              // { jobId, controller } del job in esecuzione
const cancelled = new Set();     // job annullati prima o durante l'esecuzione

function sendMsg(msg) {
  try {
    const p = chrome.runtime.sendMessage(msg);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (_) {}
}

function setStatus(text) {
  const el = document.getElementById('worker-status');
  if (el) el.textContent = text;
}

function formatBytes(bytes) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return parseFloat((bytes / Math.pow(1024, index)).toFixed(1)) + ' ' + units[index];
}

function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

function describeProgress(progress) {
  if (!progress) return '';
  const parts = [];
  if (progress.message) parts.push(progress.message);
  if (progress.total) parts.push(progress.done + '/' + progress.total);
  if (progress.bytes) parts.push(formatBytes(progress.bytes));
  return parts.join(' · ');
}

async function processJob(msg) {
  if (typeof StreamAssembler === 'undefined') throw new Error('Assembler non caricato');
  if (cancelled.has(msg.jobId)) { cancelled.delete(msg.jobId); return; }
  const controller = new AbortController();
  current = { jobId: msg.jobId, controller };
  if (StreamAssembler.setAbortSignal) StreamAssembler.setAbortSignal(controller.signal);
  const onProgress = (progress) => {
    if (controller.signal.aborted) return;
    const text = describeProgress(progress);
    if (text) setStatus(text);
    sendMsg({ type: 'WORKER_PROGRESS', jobId: msg.jobId, progress });
  };

  let out;
  try {
    if (msg.type === 'MERGE') out = await StreamAssembler.mergeUrls(msg.payload, onProgress);
    else if (msg.type === 'MERGE_MANIFESTS') out = await StreamAssembler.mergeManifests(msg.payload, onProgress);
    else out = await StreamAssembler.assemble(msg.payload, onProgress);
  } finally {
    if (StreamAssembler.setAbortSignal) StreamAssembler.setAbortSignal(null);
    if (current && current.jobId === msg.jobId) current = null;
  }
  if (controller.signal.aborted) return;

  if (out.directUrl) {
    setStatus('File pronto: salvataggio nel browser…');
    sendMsg({ type: 'WORKER_DONE', jobId: msg.jobId, directUrl: out.directUrl, filename: out.filename });
    return;
  }
  const blobUrl = URL.createObjectURL(out.blob);
  setStatus('File pronto: salvataggio nel browser…');
  sendMsg({ type: 'WORKER_DONE', jobId: msg.jobId, blobUrl, filename: out.filename });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'worker') return false;

  if (msg.type === 'PING') {
    sendResponse({ ok: true, worker: true });
    return false;
  }

  if (msg.type === 'ASSEMBLE' || msg.type === 'MERGE' || msg.type === 'MERGE_MANIFESTS') {
    sendResponse({ ok: true, worker: true });
    enqueue(() => processJob(msg)).catch((err) => {
      if (cancelled.has(msg.jobId)) { cancelled.delete(msg.jobId); return; }
      const aborted = err && err.name === 'AbortError';
      const error = aborted ? 'Annullato' : String(err && err.message || err);
      setStatus(aborted ? 'Annullato' : 'Errore: ' + error);
      sendMsg({ type: 'WORKER_ERROR', jobId: msg.jobId, error });
    });
    return false;
  }

  if (msg.type === 'CANCEL') {
    cancelled.add(msg.jobId);
    if (current && current.jobId === msg.jobId) current.controller.abort();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'REVOKE') {
    try { URL.revokeObjectURL(msg.url); } catch (_) {}
    sendResponse({ ok: true });
    return false;
  }

  return false;
});