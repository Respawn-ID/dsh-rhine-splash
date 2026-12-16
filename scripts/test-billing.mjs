import assert from 'node:assert/strict';
import { registerBilling } from '../lib/host/billing.js';

const owner = { principal: { kind: 'owner' } };
const services = { connection: {}, credentials: { resolve: async () => undefined } };
function route() {
  let entry;
  registerBilling({ get: (name) => services[name] })({
    effect: (fn) => fn(), webServer: { register(value) { entry = value; } },
  });
  assert.equal(entry.path, '/rhine-splash/balance');
  assert.equal(entry.auth, 'required');
  return async (peer, method = 'GET') => {
    const res = { setHeader() {}, end(body) { this.body = body && JSON.parse(body); } };
    await entry.handler({ method, headers: {} }, res, peer);
    return [res.statusCode, res.body];
  };
}

const savedVersion = process.env.DSH_CLIENT_VERSION;
const savedFetch = globalThis.fetch, savedNow = Date.now;
try {
  process.env.DSH_CLIENT_VERSION = '0.3.0-rc.2';
  let now = Date.now(), calls = 0, apiCalls = 0, metadata;
  Date.now = () => now;
  globalThis.fetch = async () => { apiCalls++; throw new Error('offline'); };
  services.deepseekAccount = { getBalance: async (client) => {
    calls++;
    metadata = client;
    return { status: 'ready', unrelated: 'ignored', value: [
      { currency: 'CNY', balance: '0.1' }, { currency: 'CNY', balance: '.2' },
      { currency: 'USD', balance: '-1.' },
    ], bonusWallets: [
      { currency: 'CNY', balance: '1e-2' }, { currency: 'USD', balance: '0E-16' },
    ] };
  } };
  const balance = route();
  assert.equal((await balance())[0], 403);
  assert.equal((await balance({ principal: { kind: 'viewer' } }))[0], 403);
  assert.equal((await balance(owner, 'POST'))[0], 405);
  assert.equal(calls, 0);
  const expected = [200, { status: 'ready', available: true, balances: [
    { currency: 'CNY', total: '0.31', granted: '0.01', toppedUp: '0.3' },
    { currency: 'USD', total: '-1.0000000000000000', granted: '0.0000000000000000', toppedUp: '-1' },
  ] }];
  assert.deepEqual(await Promise.all([balance(owner), balance(owner)]), [expected, expected]);
  assert.equal(metadata.version, process.env.DSH_CLIENT_VERSION);
  assert.equal(metadata.locale, Intl.DateTimeFormat().resolvedOptions().locale);
  assert.equal(metadata.timezoneOffsetSeconds, -new Date().getTimezoneOffset() * 60);
  now += 59999;
  assert.deepEqual(await balance(owner), expected);
  assert.equal(calls, 1);
  now++;
  assert.deepEqual(await balance(owner), expected);
  assert.equal(calls, 2);
  assert.equal(apiCalls, 0);

  for (const result of [
    { status: 'failed', unrelated: 'ignored' },
    { status: 'ready', value: [], bonusWallets: [] },
    ...['NaN', '1e9999999', '1e-9999999', 42].map((balance) =>
      ({ status: 'ready', value: [{ currency: 'CNY', balance }], bonusWallets: [] })),
  ]) {
    services.deepseekAccount.getBalance = async () => result;
    assert.deepEqual(await route()(owner), [200, { status: 'failed' }]);
  }
  services.deepseekAccount.getBalance = async () => null;
  const signedOut = route();
  assert.deepEqual(await signedOut(owner), [200, { status: 'no-key' }]);
  services.deepseekAccount.getBalance = async () => ({ status: 'ready', value: [{ currency: 'USD', balance: '-0.5' }], bonusWallets: [] });
  assert.deepEqual(await signedOut(owner), [200, { status: 'ready', available: false,
    balances: [{ currency: 'USD', total: '-0.5', granted: '0', toppedUp: '-0.5' }] }]);
  services.deepseekAccount.getBalance = async () => { throw new Error('offline'); };
  assert.deepEqual(await route()(owner), [200, { status: 'failed' }]);

  services.connection = { requestRejection: () => undefined };
  services.credentials.resolve = async () => ({ value: 'fixture' });
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ is_available: true,
    balance_infos: [{ currency: 'USD', total_balance: '4', granted_balance: '1', topped_up_balance: '3' }] }) });
  assert.deepEqual(await route()(), [200, { status: 'ready', available: true,
    balances: [{ currency: 'USD', total: '4', granted: '1', toppedUp: '3' }] }]);
  globalThis.fetch = async () => ({ ok: false });
  services.deepseekAccount.getBalance = async () => ({ status: 'ready', value: [], bonusWallets: [{ currency: 'USD', balance: '2' }] });
  assert.deepEqual(await route()(), [200, { status: 'ready', available: true,
    balances: [{ currency: 'USD', total: '2', granted: '2', toppedUp: '0' }] }]);
  delete services.deepseekAccount;
  assert.deepEqual(await route()(), [200, { status: 'failed' }]);
  services.credentials.resolve = async () => undefined;
  assert.deepEqual(await route()(), [200, { status: 'no-key' }]);
} finally {
  globalThis.fetch = savedFetch;
  Date.now = savedNow;
  if (savedVersion === undefined) delete process.env.DSH_CLIENT_VERSION;
  else process.env.DSH_CLIENT_VERSION = savedVersion;
}

console.log('Balance tests passed (legacy API, desktop wallets, failures, privacy and cache).');
