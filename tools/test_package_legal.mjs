import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = path => readFileSync(resolve(root, path), 'utf8').replace(/\r\n/g, '\n');

test('Vela NOTICE is an unmodified readable copy of the upstream attribution', () => {
  assert.equal(read('Vela-NOTICE.txt'), read('node_modules/@luxalgo/vela/NOTICE'));
  assert.match(read('NOTICE.md'), /Vela-NOTICE\.txt/);
});

test('onefile and its distribution bundle include licensing files', () => {
  const build = read('packaging/build.sh');
  for (const file of ['LICENSE', 'NOTICE.md', 'Vela-NOTICE.txt']) {
    assert.ok(build.includes(`--add-data "$ROOT/${file};."`), `missing embedded ${file}`);
    assert.ok(build.includes(`cp "$ROOT/${file}" "dist/${file}"`), `missing readable sidecar ${file}`);
  }
  const runtime = read('packaging/trader_train.py');
  assert.match(runtime, /os\.path\.join\(home, "licenses"\)/);
});
