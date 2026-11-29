// Tests for server.mjs that need no internet: health check, static files, safety checks.
import assert from 'node:assert/strict';
import { startServer } from '../server.mjs';
import { loadScreenerUsStocks } from '../public/js/datafeed.js';

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};

const { server, port } = await startServer({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${port}`;
const get = (path) => fetch(base + path);

await test('health check identifies the app', async () => {
  const r = await get('/api/health');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.app, 'wickline');
  assert.match(j.version, /^\d+\.\d+\.\d+/); // used by the desktop app's update notice
  assert.ok(j.features.includes('yahoo'));
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
});

await test('serves the app', async () => {
  const r = await get('/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /html/);
  assert.match(await r.text(), /<title>Wickline<\/title>/);
});

await test('serves scripts as JavaScript', async () => {
  const r = await get('/js/app.js');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /javascript/);
});

await test('refuses paths outside the app folder', async () => {
  for (const p of ['/..%2fpackage.json', '/%2e%2e/server.mjs', '/..%5c..%5cpackage.json']) {
    const r = await get(p);
    assert.ok(r.status === 403 || r.status === 404, `${p} -> ${r.status}`);
    assert.doesNotMatch(await r.text(), /"name":\s*"wickline"|startServer/);
  }
});

await test('unknown files are 404', async () => {
  assert.equal((await get('/nope.js')).status, 404);
});

await test('a badly encoded path is a 400, and the server keeps running', async () => {
  for (const p of ['/%E0', '/%', '/js/%E0%A4%A.js']) {
    const r = await get(p);
    assert.equal(r.status, 400, p);
    assert.equal((await r.json()).error, 'Bad path');
  }
  // A Host header that isn't a host name can't stop it either.
  const { request } = await import('node:http');
  const status = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/', headers: { host: 'not a host' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 400);
  assert.equal((await get('/api/health')).status, 200);
});

await test('chart API wants a symbol', async () => {
  const r = await get('/api/yahoo/chart?tf=1D');
  assert.equal(r.status, 400);
});

await test('the U.S. screener symbol list returns the largest 3,000 eligible stocks', async () => {
  const rows = Array.from({ length: 3001 }, (_, i) => ({
    symbol: `T${i}`, name: `Stock ${i}`, lastsale: '$10', marketCap: String(i + 1),
  }));
  rows.push({ symbol: 'NOPRICE', lastsale: '$0', marketCap: '1000000' });
  rows.push({ symbol: 'NOCAP', lastsale: '$10', marketCap: '' });
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith(base)) return fetchOriginal(url, options);
    assert.equal(new URL(url).hostname, 'api.nasdaq.com');
    return Response.json({ data: { rows } });
  };
  try {
    const r = await get('/api/screener?market=us&symbols=1');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), Array.from({ length: 3000 }, (_, i) => ({
      s: `T${3000 - i}`, n: `Stock ${3000 - i}`,
    })));
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

await test('Trade Finder can read the stock universe from an older server', async () => {
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ rows: [{ s: 'AAPL', n: 'Apple' }], updated: 1 });
  try {
    assert.deepEqual(await loadScreenerUsStocks(), [{ full: 'YAHOO:AAPL', name: 'Apple' }]);
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

await test('scan snapshots only accept the supported intraday timeframes', async () => {
  const r = await get('/api/yahoo/chart?symbol=SPY&tf=1D&scan=1');
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /1m, 5m, 15m, 1h/);
});

await test('replay snapshots validate the cutoff and report old history as unavailable', async () => {
  for (const q of ['scan=1&at=bad', 'scan=1&at=1.5', 'scan=1&at=99999999999', 'at=1']) {
    const r = await get(`/api/yahoo/chart?symbol=SPY&tf=5m&${q}`);
    assert.equal(r.status, 400, q);
  }
  const r = await get('/api/yahoo/chart?symbol=SPY&tf=1m&scan=1&at=1');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { bars: [], meta: {}, replayAt: 1 });
});

await test('successive replay clocks reuse Yahoo history and exclude candles still forming at each cutoff', async () => {
  const day = Math.floor(Date.now() / 86400000) * 86400 - 86400;
  const start = day + 14 * 3600 + 1800;
  const timestamp = [start, start + 300, start + 600];
  const fetchOriginal = globalThis.fetch;
  let upstream = 0;
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith(base)) return fetchOriginal(url, options);
    assert.equal(new URL(url).pathname, '/v8/finance/chart/REPLAYTEST');
    upstream++;
    const meta = { gmtoffset: -18000, tradingPeriods: [[{ start, end: start + 23400 }]] };
    const quote = [{ open: [100, 101, 102], high: [101, 102, 103], low: [99, 100, 101], close: [101, 102, 103], volume: [100, 100, 100] }];
    return Response.json({ chart: { result: [{ meta, timestamp, indicators: { quote } }] } });
  };
  try {
    for (const completed of [1, 2]) {
      const at = start + completed * 300;
      const r = await get(`/api/yahoo/chart?symbol=REPLAYTEST&tf=5m&scan=1&at=${at}`);
      assert.equal(r.status, 200);
      const snapshot = await r.json();
      assert.equal(snapshot.replayAt, at);
      assert.equal(snapshot.bars.length, completed);
    }
    assert.equal(upstream, 1);
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

await test('options API checks its input, and says when a symbol has no options', async () => {
  for (const [q, error] of [['', 'bad symbol'], ['symbol=YAHOO%3A%3Cb%3E', 'bad symbol'], ['symbol=YAHOO%3ASPY&expiry=soon', 'bad expiry'],
    ['symbol=OANDA%3AEURUSD', 'unknown source']]) {
    const r = await get(`/api/options?${q}`);
    assert.equal(r.status, 400, q);
    assert.equal((await r.json()).error, error, q);
  }
  // A coin without options is answered without asking anyone.
  const r = await get('/api/options?symbol=BINANCE%3ADOGEUSDT');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  const j = await r.json();
  assert.equal(j.symbol, 'BINANCE:DOGEUSDT');
  assert.match(j.none, /Bitcoin and Ether only/);
});

await test('the script worker may not use the network', async () => {
  const r = await get('/js/script-worker.js');
  assert.equal(r.status, 200);
  const csp = r.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self' 'unsafe-eval'/);
  assert.doesNotMatch(csp, /connect-src/); // falls back to default-src 'none'
  assert.equal((await get('/js/app.js')).headers.get('content-security-policy'), null);
});

await test('community library: index, scripts as plain text, nothing else', async () => {
  process.env.WICKLINE_COMMUNITY = 'local';
  const r = await get('/api/community/index.json');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(j.scripts.length > 10, `${j.scripts.length} scripts`);
  const s = await get(`/api/community/${j.scripts[0].file}`);
  assert.equal(s.status, 200);
  assert.match(s.headers.get('content-type'), /text\/plain/);
  assert.equal(s.headers.get('x-content-type-options'), 'nosniff');
  for (const p of ['/api/community/README.md', '/api/community/..%2f..%2fpackage.json', '/api/community/scripts/nope.js']) {
    assert.equal((await get(p)).status, 404, p);
  }
});

server.close();
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;
