/**
 * StreamTube — ffmpeg.wasm helper.
 * Caricato solo nella pagina worker (offscreen Chrome / tab Firefox).
 * Espone FFmpegHelper.mux(video, audio) e FFmpegHelper.remux(...).
 */
(function (root) {
  'use strict';

  let instance = null;
  let loading = null;
  let fileSeq = 0;
  let logs = [];
  let progressCallback = null;
  let chain = Promise.resolve();

  function logLine(line) {
    logs.push(String(line || ''));
    if (logs.length > 40) logs.shift();
  }

  async function getFFmpeg(report) {
    if (instance) return instance;
    if (!loading) {
      loading = (async () => {
        if (report) report({ phase: 'ffmpeg', message: 'Caricamento ffmpeg (30 MB, solo la prima volta)…' });
        const base = chrome.runtime.getURL('vendor/ffmpeg/');
        const mod = await import(base + 'index.js');
        const ff = new mod.FFmpeg();
        ff.on('log', ({ message }) => logLine(message));
        ff.on('progress', ({ progress }) => {
          if (!progressCallback || !Number.isFinite(progress)) return;
          progressCallback(Math.max(0, Math.min(1, progress)));
        });
        await ff.load({
          classWorkerURL: base + 'worker.js',
          coreURL: chrome.runtime.getURL('vendor/ffmpeg/core/ffmpeg-core.js'),
          wasmURL: chrome.runtime.getURL('vendor/ffmpeg/core/ffmpeg-core.wasm')
        });
        instance = ff;
        return ff;
      })();
      loading.catch(() => { loading = null; });
    }
    return loading;
  }

  function serialize(task) {
    const run = chain.then(task, task);
    chain = run.catch(() => {});
    return run;
  }

  async function runFiles(inputs, outputExt, buildArgs, report) {
    return serialize(async () => {
      const ff = await getFFmpeg(report);
      const id = ++fileSeq;
      const names = [];
      const outputName = 'out' + id + '.' + (outputExt || 'mp4');
      try {
        for (let i = 0; i < inputs.length; i++) {
          const name = 'in' + id + '_' + i + '.' + (inputs[i].ext || 'bin');
          names.push(name);
          await ff.writeFile(name, inputs[i].data);
        }
        progressCallback = report
          ? (ratio) => report({ phase: 'ffmpeg', progress: ratio, message: 'ffmpeg ' + Math.round(ratio * 100) + '%' })
          : null;
        logs = [];
        if (report) report({ phase: 'ffmpeg', message: 'Elaborazione ffmpeg…' });
        const code = await ff.exec(buildArgs(names, outputName));
        if (code !== 0) {
          const detail = logs.filter(Boolean).slice(-3).join(' | ');
          throw new Error('ffmpeg ha fallito' + (detail ? ': ' + detail : ' (codice ' + code + ')'));
        }
        return await ff.readFile(outputName);
      } finally {
        progressCallback = null;
        for (const name of names.concat(outputName)) {
          try { await ff.deleteFile(name); } catch (_) {}
        }
      }
    });
  }

  async function mux(video, videoExt, audio, audioExt, outputExt, report) {
    return runFiles(
      [{ data: video, ext: videoExt }, { data: audio, ext: audioExt }],
      outputExt,
      (names, out) => ['-i', names[0], '-i', names[1], '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy']
        .concat(outputExt === 'mp4' ? ['-movflags', '+faststart'] : [])
        .concat([out]),
      report
    );
  }

  async function remux(data, inputExt, outputExt, report) {
    return runFiles(
      [{ data, ext: inputExt }],
      outputExt,
      (names, out) => ['-i', names[0], '-c', 'copy']
        .concat(outputExt === 'mp4' ? ['-movflags', '+faststart'] : [])
        .concat([out]),
      report
    );
  }

  root.FFmpegHelper = { mux, remux, getFFmpeg };
})(typeof self !== 'undefined' ? self : globalThis);