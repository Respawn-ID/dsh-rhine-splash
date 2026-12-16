import { createRequire } from 'node:module';
import { refuseRequest, reply } from './http.js';

/** Validate balance data without exposing any upstream fields beyond amounts. */
export function parseBalance(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)
    || typeof json.is_available !== 'boolean' || !Array.isArray(json.balance_infos)) return null;
  const amount = (value) => typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value);
  const balances = json.balance_infos.filter((entry) => entry && ['CNY', 'USD'].includes(entry.currency)
    && [entry.total_balance, entry.granted_balance, entry.topped_up_balance].every(amount))
    .map((entry) => ({ currency: entry.currency, total: entry.total_balance,
      granted: entry.granted_balance, toppedUp: entry.topped_up_balance }));
  return balances.length ? { status: 'ready', available: json.is_available, balances } : null;
}

// Harness wallets accept decimal strings including .5 and 0E-16. Keep
// additions exact until the client formats each currency for display.
function sumAmounts(amounts) {
  const parts = amounts.map((amount) => {
    const match = typeof amount === 'string' && /^(-?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(amount);
    if (!match || !(match[2] || match[3])) throw new Error('Invalid wallet amount');
    const [, sign, integer, fraction = '', exponent = '0'] = match;
    const scale = fraction.length - Number(exponent);
    if (Math.abs(scale) > 1000 || !Number.isFinite(Number(amount))) throw new Error('Wallet amount out of range');
    return { units: BigInt(sign + integer + fraction), scale };
  });
  const scale = Math.max(0, ...parts.map((part) => part.scale));
  const units = parts.reduce((sum, part) => sum + part.units * 10n ** BigInt(scale - part.scale), 0n);
  if (!scale) return String(units);
  const digits = String(units < 0n ? -units : units).padStart(scale + 1, '0');
  return (units < 0n ? '-' : '') + digits.slice(0, -scale) + '.' + digits.slice(-scale);
}

async function readAccountBalance(ctx) {
  const account = ctx.get('deepseekAccount');
  if (typeof account?.getBalance !== 'function') return null;
  // Desktop supplies the UI version. A web installation may expose the
  // matching account package alongside the plugin instead.
  let version = process.env.DSH_CLIENT_VERSION;
  if (!version) {
    try { version = createRequire(import.meta.url)('@deepseek-ai/dsh-deepseek-account/package.json').version; }
    catch { return null; }
  }
  const detail = await account.getBalance({
    version, locale: Intl.DateTimeFormat().resolvedOptions().locale,
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  });
  if (detail == null) return null; // Signed out.
  if (detail.status !== 'ready' || !Array.isArray(detail.value) || !Array.isArray(detail.bonusWallets)) return { status: 'failed' };
  const balances = [];
  for (const currency of ['CNY', 'USD']) {
    const amounts = (wallets) => wallets.filter((wallet) => wallet.currency === currency).map((wallet) => wallet.balance);
    const recharge = amounts(detail.value), bonus = amounts(detail.bonusWallets);
    if (!recharge.length && !bonus.length) continue;
    balances.push({ currency, total: sumAmounts([...recharge, ...bonus]), granted: sumAmounts(bonus), toppedUp: sumAmounts(recharge) });
  }
  if (!balances.length) return { status: 'failed' };
  return { status: 'ready', available: balances.some((entry) => Number(entry.total) > 0), balances };
}

async function readApiBalance(ctx) {
  const credentials = ctx.get('credentials');
  const value = credentials === undefined ? process.env.DEEPSEEK_API_KEY
    : (await credentials.resolve('DEEPSEEK_API_KEY'))?.value;
  const key = typeof value === 'string' ? value.trim() : '';
  if (!key) return { status: 'no-key' };
  if (!/^[\x21-\x7e]+$/.test(key)) return { status: 'failed' };
  const response = await fetch('https://api.deepseek.com/user/balance', {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  return (response.ok && parseBalance(await response.json())) || { status: 'failed' };
}

/** Add balance caching and return its route registrar for the shared webServer inject. */
export function registerBilling(ctx) {
  let balanceCache, balanceCachedAt = 0, balancePending;
  const loadBalance = async () => {
    if (balanceCache && Date.now() - balanceCachedAt < 60000) return balanceCache;
    if (balancePending) return balancePending;
    balancePending = (async () => {
      let result;
      try {
        const api = await readApiBalance(ctx).catch(() => ({ status: 'failed' }));
        result = api.status === 'ready' ? api : (await readAccountBalance(ctx)) ?? api;
      } catch {
        result = { status: 'failed' };
      }
      if (result.status === 'no-key') return result;
      balanceCache = result;
      balanceCachedAt = Date.now();
      return result;
    })();
    try { return await balancePending; }
    finally { balancePending = undefined; }
  };
  return (child) => {
    child.effect(() => child.webServer.register({
      kind: 'exact', path: '/rhine-splash/balance', auth: 'required',
      handler: async (req, res, peer) => {
        // The balance GET predates the plugin header and is also used by older clients.
        if (refuseRequest(ctx, req, res, 'GET', peer, { requireHeader: false })) return;
        reply(res, 200, await loadBalance());
      },
    }));
  };
}
