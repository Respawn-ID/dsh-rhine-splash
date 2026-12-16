import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { deletionQueue, drainDeletions, registerArchives } from '../lib/host/archives.js';
import { registerNotify } from '../lib/host/notify.js';
import { registerUpdate } from '../lib/host/update.js';

// The 0.2 web server passes only req/res. In 0.3 it passes the admitted peer too.
const owner = { principal: { kind: 'owner' } };
const viewer = { principal: { kind: 'viewer' } };
const headers = { 'x-rhine-splash': '1' };
function route(register) {
  let entry;
  register({ effect: (fn) => fn(), webServer: { register(value) { entry = value; } } });
  return async (peer, body, requestHeaders = headers, remoteAddress = '127.0.0.1') => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      method: body ? 'POST' : 'GET', headers: requestHeaders, socket: { remoteAddress },
    });
    const res = { setHeader() {}, end(text) { this.body = text && JSON.parse(text); } };
    await entry.handler(req, res, peer);
    assert.equal(entry.auth, 'required');
    return [res.statusCode, res.body?.status];
  };
}

const services = { connection: {} };
const ctx = { get: (name) => services[name], emit() {} };
const savedFetch = globalThis.fetch;
try {
  let checks = 0, notices = 0;
  globalThis.fetch = async () => { checks++; return { ok: true, json: async () => ({ version: '0.2.10' }) }; };
  const update = route(registerUpdate(ctx, { version: '0.2.10' }));
  const notify = route(registerNotify(ctx, { platform: 'win32', show: async () => { notices++; return 'shown'; } }));
  const sample = { title: 'Test', body: 'Done' };
  for (const peer of [undefined, null, {}, viewer]) {
    assert.equal((await update(peer))[0], 403);
    assert.equal((await notify(peer, sample))[0], 403);
  }
  assert.equal((await update(owner, undefined, {}))[0], 403);
  assert.equal((await notify(owner))[0], 405);
  assert.deepEqual([checks, notices], [0, 0]);
  assert.deepEqual(await update(owner), [200, 'ready']);
  assert.deepEqual(await notify(owner, sample), [200, 'shown']);
  assert.deepEqual([checks, notices], [1, 1]);
  services.connection = { requestRejection: () => 401 };
  assert.equal((await update())[0], 401);
  assert.equal((await update(owner))[0], 401);
  services.connection = { requestRejection: () => undefined };
  assert.equal((await update(viewer))[0], 403);
  assert.deepEqual(await update(), [200, 'ready']);
  assert.deepEqual(await notify(undefined, sample), [200, 'shown']);
  delete services.connection;
  assert.equal((await update(undefined, undefined, headers, '192.0.2.1'))[0], 403);
  assert.equal((await update(viewer))[0], 403);
  assert.deepEqual(await update(), [200, 'ready']);
} finally { globalThis.fetch = savedFetch; }

const base = mkdtempSync(join(tmpdir(), 'rhine-routes-'));
try {
  const root = join(base, 'sessions');
  const ids = ['session-now', 'session-later', 'session-cancel'];
  const loaded = new Set(ids.slice(1));
  for (const id of ids) mkdirSync(join(root, id), { recursive: true });
  services.connection = {};
  services.workspaceRegistry = {
    archivedSessionIds: [...ids],
    unarchiveSession(id) { this.archivedSessionIds = this.archivedSessionIds.filter((entry) => entry !== id); },
  };
  services.sessions = { get: (id) => loaded.has(id) ? {} : undefined };
  const remove = route(registerArchives(ctx, { warn: assert.fail }));
  services.sessionPersistence = { rootPath: join(base, 'sessions.sqlite'), list: () => [] };
  for (const id of ids) assert.deepEqual(await remove(owner, { sessionId: id }), [501, 'unsupported']);
  services.sessionPersistence = {
    root, list: () => ids.map((id) => ({ header: { id } })),
    locate: ({ id }) => ({ path: join(root, id, 'session.jsonl') }),
  };
  const queue = deletionQueue(services.sessionPersistence);
  for (const peer of [undefined, viewer]) {
    for (const id of ids) assert.equal((await remove(peer, { sessionId: id }))[0], 403);
  }
  assert.deepEqual(await queue.read(), []);
  assert.ok(ids.every((id) => existsSync(join(root, id))));
  assert.deepEqual(await remove(owner, { sessionId: ids[0] }), [200, 'deleted']);
  assert.equal(existsSync(join(root, ids[0])), false);
  for (const id of loaded) assert.deepEqual(await remove(owner, { sessionId: id }), [202, 'scheduled']);
  assert.deepEqual(await queue.read(), [...loaded]);
  services.workspaceRegistry.unarchiveSession(ids[2]);
  loaded.clear();
  await drainDeletions(ctx, queue);
  assert.deepEqual(await queue.read(), []);
  assert.equal(existsSync(join(root, ids[1])), false);
  assert.equal(existsSync(join(root, ids[2])), true);
} finally { rmSync(base, { recursive: true, force: true }); }

console.log('Host route tests passed (legacy admission, owner-only peer, update, notifications and archive lifecycle).');
