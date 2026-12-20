'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const assembler = require('../utils/stream-assembler.js');

test('sanitizeFilename toglie caratteri illegali e punti iniziali', () => {
  assert.strictEqual(assembler.sanitizeFilename('a/b:c*?"<>|'), 'a b c');
  assert.strictEqual(assembler.sanitizeFilename('  ...video  '), 'video');
  assert.strictEqual(assembler.sanitizeFilename('', 'fallback'), 'fallback');
});

test('filenameFor preferisce il nome del file, altrimenti il titolo', () => {
  assert.strictEqual(assembler.filenameFor('https://x.tld/a/episodio.mp4?sig=1', 'Titolo', 'mp4'), 'episodio.mp4');
  assert.strictEqual(assembler.filenameFor('https://x.tld/videoplayback?itag=18', 'Titolo', 'mp4'), 'Titolo.mp4');
  assert.strictEqual(assembler.filenameFor('https://x.tld/a/clip.ts', 'Titolo', 'mp4'), 'clip.mp4');
});

test('parseIsoDuration legge le durate DASH', () => {
  assert.strictEqual(assembler.parseIsoDuration('PT1H2M3.5S'), 3723.5);
  assert.strictEqual(assembler.parseIsoDuration('PT30S'), 30);
  assert.strictEqual(assembler.parseIsoDuration('P1DT1H'), 90000);
  assert.strictEqual(assembler.parseIsoDuration(''), 0);
});

test('fillTemplate sostituisce i placeholder DASH', () => {
  const out = assembler.fillTemplate(
    'seg-$Number%05d$-$Time$-$RepresentationID$-$Bandwidth$.m4s',
    { Number: 7, Time: 12345, RepresentationID: 'v1', Bandwidth: 800000 }
  );
  assert.strictEqual(out, 'seg-00007-12345-v1-800000.m4s');
});

test('parseHlsVariants legge banda, risoluzione e gruppo audio', () => {
  const text = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
    'low/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"',
    'high/index.m3u8'
  ].join('\n');
  const variants = assembler.parseHlsVariants(text);
  assert.strictEqual(variants.length, 2);
  assert.deepStrictEqual(variants[0], { url: 'low/index.m3u8', bandwidth: 800000, height: 360, audioGroup: '' });
  assert.deepStrictEqual(variants[1], { url: 'high/index.m3u8', bandwidth: 2400000, height: 720, audioGroup: 'aud' });
});

test('parseHlsAudioRefs legge le tracce audio separate', () => {
  const text = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Italiano",DEFAULT=YES,LANGUAGE="it",CHANNELS="2",URI="audio/it.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=NO,LANGUAGE="en",URI="audio/en.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="Italian",URI="subs/it.m3u8"'
  ].join('\n');
  const refs = assembler.parseHlsAudioRefs(text);
  assert.strictEqual(refs.length, 2);
  assert.deepStrictEqual(refs[0], {
    uri: 'audio/it.m3u8', groupId: 'aud', name: 'Italiano', language: 'it', isDefault: true, channels: '2'
  });
  assert.strictEqual(refs[1].isDefault, false);
});

test('parseHlsMedia risolve URL relativi, MAP e byterange', () => {
  const text = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:4,',
    'seg1.m4s',
    '#EXTINF:4,',
    '#EXT-X-BYTERANGE:1000@0',
    'file.ts',
    '#EXTINF:4,',
    '#EXT-X-BYTERANGE:2000',
    'file.ts'
  ].join('\n');
  const media = assembler.parseHlsMedia(text, 'https://cdn.example.com/path/master.m3u8');
  assert.strictEqual(media.fmp4, true);
  assert.strictEqual(media.init, 'https://cdn.example.com/path/init.mp4');
  assert.strictEqual(media.segments[0].url, 'https://cdn.example.com/path/seg1.m4s');
  assert.deepStrictEqual(media.segments[1].range, { offset: 0, length: 1000 });
  assert.deepStrictEqual(media.segments[2].range, { offset: 1000, length: 2000 });
});

test('parseHlsMedia gestisce chiavi AES-128 e rifiuta SAMPLE-AES', () => {
  const aes = [
    '#EXTM3U',
    '#EXT-X-MEDIA-SEQUENCE:10',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x000102030405060708090a0b0c0d0e0f',
    '#EXTINF:4,',
    'seg1.ts',
    '#EXTINF:4,',
    'seg2.ts'
  ].join('\n');
  const media = assembler.parseHlsMedia(aes, 'https://cdn.example.com/path/master.m3u8');
  assert.strictEqual(media.segments[0].key.uri, 'https://cdn.example.com/path/key.bin');
  assert.strictEqual(media.segments[0].sequence, 10);
  assert.strictEqual(Array.from(media.segments[0].key.iv).slice(0, 3).join(','), '0,1,2');
  assert.strictEqual(media.segments[1].sequence, 11);

  const drm = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key.bin"',
    '#EXTINF:4,',
    'seg1.ts'
  ].join('\n');
  assert.throws(() => assembler.parseHlsMedia(drm, 'https://cdn.example.com/master.m3u8'), /DRM/);
});

test('assemble scarica init + segmenti e li concatena in ordine', async () => {
  const files = {
    '/master.m3u8': '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360\nmedia.m3u8\n',
    '/media.m3u8': '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\nseg1.m4s\n#EXTINF:1,\nseg2.m4s\n#EXT-X-ENDLIST\n',
    '/init.mp4': 'II',
    '/seg1.m4s': 'AAAA',
    '/seg2.m4s': 'BB'
  };
  const server = http.createServer((req, res) => {
    const body = files[req.url.split('?')[0]];
    if (!body) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': req.url.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const progress = [];
  try {
    const out = await assembler.assemble({
      url: 'http://127.0.0.1:' + port + '/master.m3u8',
      title: 'Test video',
      headers: { Range: 'bytes=0-1' } // deve essere ignorato
    }, (event) => progress.push(event));

    assert.strictEqual(out.filename, 'Test video.mp4');
    assert.strictEqual(await out.blob.text(), 'IIAAAABB');
    const last = progress[progress.length - 1];
    assert.deepStrictEqual({ done: last.done, total: last.total }, { done: 3, total: 3 });
  } finally {
    server.close();
  }
});