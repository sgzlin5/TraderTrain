import test from 'node:test';
import assert from 'node:assert/strict';
import { MultiReplay, Workspace } from '../app/src/workspace.js';

test('a failed replay seek is reported and blocks further steps', async () => {
  const replay = { cursor: 1, pause() {}, async setStart() { throw Error('broken'); }, async step() { throw Error('must not run'); } };
  const multi = new MultiReplay([replay]);
  assert.equal(await multi.setStart(2), false);
  assert.equal(await multi.step(), 0);
});

test('failure to construct a replacement keeps the old chart', async () => {
  let removed = false, disposed = false;
  const old = { profile: { id: 'old' }, app: { periodKey: '1m', dispose() { disposed = true; } }, el: { remove() { removed = true; } } };
  const ws = new Workspace({}, old.profile);
  ws.cells = [old];
  ws._createCell = async () => { throw Error('load failed'); };
  await assert.rejects(ws.setCellSymbol(0, { id: 'new' }), /load failed/);
  assert.equal(ws.cells[0], old);
  assert.equal(removed, false);
  assert.equal(disposed, false);
});
