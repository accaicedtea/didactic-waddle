'use strict';

const test = require('node:test');
const assert = require('node:assert');
const site = require('../utils/site.js');

test('normalizeSubfolder tiene solo sottocartelle relative e sicure', () => {
  assert.strictEqual(site.normalizeSubfolder('StreamTube/Video'), 'StreamTube/Video');
  assert.strictEqual(site.normalizeSubfolder('/home/acca/Downloads'), 'home/acca/Downloads');
  assert.strictEqual(site.normalizeSubfolder('../../etc/passwd'), 'etc/passwd');
  assert.strictEqual(site.normalizeSubfolder('a\\b:c*?'), 'a/b c');
  assert.strictEqual(site.normalizeSubfolder('   '), '');
  assert.strictEqual(site.normalizeSubfolder('C:\\Users\\acca\\Video'), 'C/Users/acca/Video');
});