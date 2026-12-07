// Tests for the stock screener: metrics, signals, insights (lib/screener.mjs) and the
// ideas/filters/sorting in the panel (public/js/screener.js).
import assert from 'node:assert/strict';
import { rsi, technicals, signals, buildRow, insights } from '../lib/screener.mjs';
import { applyScreen, IDEAS, fmtCap, Screener } from '../public/js/screener.js';
import { evaluateTradeScan, prepareTradeSnapshot } from '../public/js/trade-scan.js';
import { compareTradeRows, prioritizeTradeMarkets, TradeFinder } from '../public/js/trade-finder.js';
import { loadTradeSnapshot } from '../public/js/datafeed.js';

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};
const NOW = 1_800_000_000;

{
  const data = { rows: Array.from({ length: 307 }, (_, i) => ({ s: `T${i}`, n: `Stock ${i}`, c: i - 2, m: 5000 })) };
  const stockScreen = Object.assign(Object.create(Screener.prototype), { data, state: { market: 'us', idea: 'gainers' } });
  const screened = await stockScreen.getScreenedStocks(new AbortController().signal);
  test('Screened gives both Finders every filtered Stocks row in screen order', () => {
    assert.equal(screened.market, 'us');
    assert.equal(screened.rows.length, 304);
    assert.deepEqual(screened.rows[0], { full: 'YAHOO:T306', name: 'Stock 306' });
    assert.equal(screened.rows.at(-1).full, 'YAHOO:T3');
  });
}

test('Trade Finder ranks by the deepest passed gate and sorts peers on their next gate', () => {
  const gates = [{ format: 'multiple', order: 'desc' }, { format: 'number', order: 'asc' }, { format: 'r', order: 'desc' }];
  const example = (name, ...values) => ({ name, status: 'no-setup', gates: values.map((value, i) => ({ value, passed: i < values.length - 1 })) });
  const rows = [example('low volume', 0.34), example('wide spread', 3, 4), example('low R', 1.25, 2, 1.1),
    example('high volume', 1.2), example('tight spread', 1.3, 2), example('high R', 1.25, 2, 2.5), example('missing volume', null)];
  rows.sort((a, b) => compareTradeRows(a, b, gates));
  assert.deepEqual(rows.map(({ name }) => name), ['high R', 'low R', 'tight spread', 'wide spread', 'high volume', 'low volume', 'missing volume']);
});

test('previous-bar gate progress sets the fetch order ahead of the active chart', () => {
  const markets = ['active', 'one', 'two', 'near', 'unknown', 'match'].map((full) => ({ full }));
  const gates = Array.from({ length: 3 }, () => ({ format: 'number', order: 'desc' }));
  const pass = { passed: true, value: 1 };
  const row = (...gates) => ({ status: 'no-setup', gates });
  const previous = new Map([
    ['match', { status: 'match', setup: {} }],
    ['one', row(pass, { passed: false, value: 0.2 })],
    ['two', row(pass, pass, { passed: false, value: 0.1 })],
    ['near', row(pass, { passed: false, value: 0.8 })],
  ]);
  prioritizeTradeMarkets(markets, previous, gates, 'active');
  assert.deepEqual(markets.map(({ full }) => full), ['match', 'two', 'near', 'one', 'active', 'unknown']);
});

test('RSI: 100 on a steady rise, 0 on a steady fall, 50 when flat', () => {
  const rise = Array.from({ length: 30 }, (_, i) => 100 + i);
  assert.equal(rsi(rise), 100);
  assert.equal(rsi(rise.slice().reverse()), 0);
  assert.equal(rsi(Array(30).fill(10)), 50);
  assert.equal(rsi([1, 2, 3]), null);
});

test('technicals: returns, breakout, streak', () => {
  const closes = Array.from({ length: 260 }, (_, i) => 100 + i * 0.1);
  closes.push(150); // jumps above the last 20 days' range
  const t = technicals(closes);
  assert.ok(t.hi20 && !t.lo20);
  assert.ok(t.r1w > 0 && t.r1m > 0 && t.r3m > 0);
  assert.ok(t.streak >= 2, `streak ${t.streak}`);
  assert.ok(t.rsi > 70);
});

test('technicals: spots a fresh golden cross', () => {
  // Long slide, then a sharp rally: the 50-day average climbs back over the 200-day.
  const closes = [...Array.from({ length: 200 }, (_, i) => 200 - i * 0.5), ...Array.from({ length: 60 }, (_, i) => 100 + i * 4)];
  let found = null;
  for (let end = 230; end <= closes.length; end++) {
    const t = technicals(closes.slice(0, end));
    if (t.cross?.type === 'golden') { found = t.cross; break; }
  }
  assert.ok(found && found.daysAgo === 0, JSON.stringify(found));
});

test('technicals: too little history gives nulls, not errors', () => {
  const t = technicals([10, 11, 12]);
  assert.equal(t.rsi, null);
  assert.equal(t.r1m, null);
  assert.equal(t.cross, null);
  assert.equal(technicals([]), null);
});

const base = { s: 'TEST', n: 'Test Inc', p: 100, c: 1, v: 1e6, m: 5e9, sec: 'Technology', ind: 'Software' };
const quote = (extra) => ({
  regularMarketPrice: 110, regularMarketChangePercent: 5, regularMarketVolume: 3e6, averageDailyVolume10Day: 1e6,
  regularMarketOpen: 108, regularMarketPreviousClose: 104.76, fiftyDayAverage: 100, twoHundredDayAverage: 90,
  fiftyTwoWeekHigh: 110, fiftyTwoWeekLow: 60, marketCap: 6e9, earningsTimestamp: NOW + 2 * 86400, ...extra,
});

test('buildRow: metrics from quote data', () => {
  const r = buildRow(base, quote(), null, NOW);
  assert.equal(r.p, 110);
  assert.equal(r.c, 5);
  assert.equal(r.rv, 3);
  assert.equal(r.d50, 10);
  assert.equal(r.d200, 22.22); // (110 - 90) / 90
  assert.equal(r.gap, 3.09);
  assert.equal(r.h52, 0);
  assert.equal(r.m, 6e9);
});

test('signals: new high, unusual volume, gap up, uptrend, earnings', () => {
  const r = buildRow(base, quote(), { rsi: 75, cross: { type: 'golden', daysAgo: 3 } }, NOW);
  for (const tag of ['new-high', 'unusual-volume', 'gap-up', 'uptrend', 'earnings', 'overbought', 'golden-cross']) {
    assert.ok(r.sig.includes(tag), `${tag} missing from ${r.sig}`);
  }
  assert.ok(!r.sig.includes('downtrend') && !r.sig.includes('new-low'));
});

test('signals: new low, gap down, downtrend, oversold', () => {
  const q = quote({ regularMarketPrice: 60, regularMarketOpen: 58, regularMarketPreviousClose: 64, fiftyDayAverage: 70, twoHundredDayAverage: 80, regularMarketVolume: 1e6 });
  const r = buildRow(base, q, { rsi: 22 }, NOW);
  for (const tag of ['new-low', 'gap-down', 'downtrend', 'oversold']) assert.ok(r.sig.includes(tag), `${tag} missing from ${r.sig}`);
  assert.ok(!r.sig.includes('unusual-volume'));
});

test('buildRow works with list data only (no quote, no history)', () => {
  const r = buildRow(base, null, null, NOW);
  assert.equal(r.p, 100);
  assert.equal(r.rv, null);
  assert.equal(r.rsi, null);
  assert.deepEqual(r.sig, []);
});

test('earnings more than a week away is not flagged', () => {
  assert.ok(!signals({ p: 1, er: NOW + 9 * 86400 }, NOW).includes('earnings'));
});

test('insights: breadth, participation, sectors', () => {
  const rows = [
    { c: 2, d50: 1, d200: 1, sec: 'Tech', m: 10, sig: ['new-high'] },
    { c: 1, d50: 1, d200: -1, sec: 'Tech', m: 10, sig: [] },
    { c: -1, d50: -1, d200: -1, sec: 'Energy', m: 10, sig: ['new-low', 'unusual-volume'] },
    ...Array.from({ length: 5 }, () => ({ c: 3, d50: 2, d200: 2, sec: 'Tech', m: 10, sig: [] })),
    ...Array.from({ length: 5 }, () => ({ c: -2, d50: -2, d200: -2, sec: 'Energy', m: 10, sig: [] })),
  ];
  const i = insights(rows);
  assert.equal(i.up, 7);
  assert.equal(i.down, 6);
  assert.equal(i.newHighs, 1);
  assert.equal(i.newLows, 1);
  assert.equal(i.unusualVolume, 1);
  assert.equal(i.sectors[0].sec, 'Tech');
  assert.ok(i.sectors[0].change > 0 && i.sectors.at(-1).change < 0);
  assert.equal(i.above50, 54);
});

const rows = [
  { s: 'AAA', p: 50, c: 6, rv: 3, m: 5e9, av: 2e6, sec: 'Tech', rsi: 60, r1m: 8, gap: 4, sig: ['unusual-volume', 'uptrend', 'gap-up'] },
  { s: 'BBB', p: 20, c: -7, rv: 1, m: 3e9, av: 1e6, sec: 'Energy', rsi: 25, r1m: -12, gap: -5, sig: ['oversold', 'downtrend', 'gap-down'] },
  { s: 'CCC', p: 300, c: 2, rv: 2.5, m: 4e11, av: 5e6, sec: 'Tech', rsi: 55, r1m: 3, gap: 0, sig: ['unusual-volume', 'uptrend'] },
  { s: 'DDD', p: 3, c: 9, rv: 0.5, m: 1e8, av: 5e4, sec: 'Health', rsi: null, r1m: null, gap: 1, sig: [] },
];

test('ideas: gainers largest first, losers smallest first', () => {
  assert.deepEqual(applyScreen(rows, { idea: 'gainers' }).map((r) => r.s), ['DDD', 'AAA', 'CCC']);
  assert.deepEqual(applyScreen(rows, { idea: 'losers' }).map((r) => r.s), ['BBB']);
});

test('ideas: unusual volume, uptrend, oversold, gaps', () => {
  assert.deepEqual(applyScreen(rows, { idea: 'unusual' }).map((r) => r.s), ['AAA', 'CCC']);
  assert.deepEqual(applyScreen(rows, { idea: 'uptrend' }).map((r) => r.s), ['AAA', 'CCC']);
  assert.deepEqual(applyScreen(rows, { idea: 'oversold' }).map((r) => r.s), ['BBB']);
  assert.deepEqual(applyScreen(rows, { idea: 'gaps' }).map((r) => r.s), ['BBB', 'AAA']);
});

test('filters: market cap, volume, sector, price', () => {
  assert.deepEqual(applyScreen(rows, { idea: 'all', cap: 2e9 }).map((r) => r.s), ['CCC', 'AAA', 'BBB']);
  assert.deepEqual(applyScreen(rows, { idea: 'all', vol: 1.5e6 }).map((r) => r.s), ['CCC', 'AAA']);
  assert.deepEqual(applyScreen(rows, { idea: 'all', sector: 'Tech' }).map((r) => r.s), ['CCC', 'AAA']);
  assert.deepEqual(applyScreen(rows, { idea: 'all', priceMin: 25 }).map((r) => r.s), ['CCC', 'AAA']);
});

test('clicked column sorting, with missing values last', () => {
  assert.deepEqual(applyScreen(rows, { idea: 'all' }, ['rsi', 1]).map((r) => r.s), ['BBB', 'CCC', 'AAA', 'DDD']);
  assert.deepEqual(applyScreen(rows, { idea: 'all' }, ['rsi', -1]).map((r) => r.s), ['AAA', 'CCC', 'BBB', 'DDD']);
  assert.deepEqual(applyScreen(rows, { idea: 'all' }, ['s', 1]).map((r) => r.s), ['AAA', 'BBB', 'CCC', 'DDD']);
});

test('every idea has a label, a hint and a sort', () => {
  for (const x of IDEAS) assert.ok(x.id && x.label && x.hint && x.sort?.length === 2, x.id);
});

test('market cap formatting', () => {
  assert.equal(fmtCap(3.2e12), '$3.20T');
  assert.equal(fmtCap(4.5e11), '$450B');
  assert.equal(fmtCap(2.15e9), '$2.1B');
  assert.equal(fmtCap(3.5e8), '$350M');
  assert.equal(fmtCap(null), '—');
});

test('other markets: the size filter works in dollars, caps show in their currency', () => {
  const rows = [
    { s: '7203.T', p: 3000, c: 1, m: 4e13, v: 1e7, sig: [] }, // about $260B at 0.0065
    { s: '9999.T', p: 500, c: 2, m: 1e11, v: 1e6, sig: [] }, // about $650M
  ];
  assert.deepEqual(applyScreen(rows, { idea: 'all', cap: 2e9, fx: 0.0065 }).map((r) => r.s), ['7203.T']);
  assert.deepEqual(applyScreen(rows, { idea: 'all', cap: 2e9, fx: null }).map((r) => r.s), ['7203.T', '9999.T']);
  assert.match(fmtCap(4e13, 'JPY'), /40/);
  assert.match(fmtCap(4e13, 'JPY'), /¥|JP/);
  assert.equal(fmtCap(2.5e12), '$2.50T');
});

test('no volume yet means unknown, not zero relative volume', () => {
  const r = buildRow({ s: '005930.KS', p: 100 }, { regularMarketPrice: 100, regularMarketVolume: 0, averageDailyVolume10Day: 1e6 });
  assert.equal(r.v, null);
  assert.equal(r.rv, null);
  assert.equal(r.av, 1e6);
});

const scanStep = 300;
const scanStart = 1_800_028_800;
const scanNow = scanStart + 13 * scanStep + 10;
const scanBar = (time, open, high, low, close, volume = 100) => ({ time, open, high, low, close, volume });

function scanFixture() {
  const historical = Array.from({ length: 5 }, (_, i) => scanBar(scanStart - 86400 + i * scanStep, 101, i === 2 ? 106 : 102, 99, 101));
  const session = Array.from({ length: 12 }, (_, i) => scanBar(scanStart + i * scanStep, 100.2, 100.9, 100, 100.5));
  session.push(scanBar(scanStart + 12 * scanStep, 100.8, 101.4, 100.7, 101.35, 200));
  const meta = { regularSession: { start: scanStart, end: scanStart + 23400 }, price: 101.36, quoteTime: scanNow - 3 };
  return { bars: [...historical, ...session], meta };
}

test('trade finder ranks a confirmed 3R breakout using the nearest completed swing', () => {
  const d = scanFixture();
  const r = evaluateTradeScan(d, { now: scanNow, step: scanStep });
  assert.equal(r.status, 'match');
  assert.equal(r.setup.kind, 'range-break');
  assert.equal(r.setup.target, 106);
  assert.equal(r.setup.entry, d.meta.price);
  assert.equal(r.setup.relativeVolume, 2);
  assert.ok(r.setup.ratio >= 3);

  // An incomplete bar's high is not a confirmed level, and a price that already hit the stop is out.
  d.bars.push(scanBar(scanStart + 13 * scanStep, 101.35, 106.1, 100.5, 101.4));
  assert.equal(evaluateTradeScan(d, { now: scanNow, step: scanStep }).status, 'no-setup');
});

test('trade finder rejects delayed, stale, closed and invalidated setups', () => {
  const d = scanFixture();
  const options = { now: scanNow, step: scanStep };
  assert.equal(evaluateTradeScan({ ...d, meta: { ...d.meta, dataDelayMinutes: 10 } }, options).status, 'delayed');
  assert.equal(evaluateTradeScan(d, { ...options, now: scanStart + 23400 }).status, 'closed');
  assert.equal(evaluateTradeScan(d, { ...options, now: scanNow + 900 }).status, 'stale');
  assert.equal(evaluateTradeScan({ ...d, meta: { ...d.meta, price: 104.9 } }, options).status, 'no-setup');
  assert.equal(evaluateTradeScan({ ...d, meta: { ...d.meta, regularSession: null } }, options).status, 'unavailable');
});

test('replay uses only candles completed by the replay clock and ignores live quotes', () => {
  const d = scanFixture();
  const signal = d.bars.at(-1);
  d.replayAt = scanNow;
  d.meta = { ...d.meta, quoteTime: scanNow - 1, price: 500, dataDelayMinutes: 15 };
  d.bars.push(scanBar(scanStart + 13 * scanStep, 500, 510, 490, 500));
  const options = { now: scanNow, step: scanStep, replay: true };
  const prepared = prepareTradeSnapshot(d, options);
  assert.equal(prepared.bars.at(-1).time, signal.time);
  assert.equal(prepared.market.price, signal.close);
  assert.equal(prepared.market.forming, null);
  assert.equal(prepared.market.signalAt, signal.time + scanStep);
  assert.equal(evaluateTradeScan(d, options).status, 'match');
  assert.deepEqual(prepareTradeSnapshot({ ...d, replayAt: scanNow + 1 }, options), { status: 'unavailable', reason: 'replay-unconfirmed' });
  assert.deepEqual(prepareTradeSnapshot({ ...d, bars: [] }, options), { status: 'unavailable', reason: 'replay-no-history' });
  assert.equal(prepareTradeSnapshot({ ...d, meta: { regularSession: null } }, options).status, 'closed');
});

test('opening-range replay distinguishes the first candle, warmup, and missing candles', () => {
  const d = scanFixture();
  const evaluateAt = (now) => evaluateTradeScan({ ...d, replayAt: now }, { now, step: scanStep, replay: true });
  assert.deepEqual(evaluateAt(scanStart), { status: 'warming', reason: 'first-candle' });
  const atThirdClose = scanStart + 3 * scanStep;
  const warmup = evaluateAt(atThirdClose);
  assert.equal(warmup.reason, 'opening-warmup');
  assert.equal(warmup.observation.completedCandles, 3);
  assert.equal(warmup.observation.signalAt, atThirdClose);
  const atFourthClose = scanStart + 4 * scanStep;
  assert.equal(evaluateAt(atFourthClose).status, 'no-setup');
  d.bars = d.bars.filter((bar) => bar.time !== scanStart + scanStep);
  assert.equal(evaluateAt(atFourthClose).reason, 'candle-gap');
});

test('replay can evaluate an hourly candle shortened by the end of a session', () => {
  const start = scanStart;
  const end = start + 90 * 60;
  const d = { bars: [scanBar(start, 100, 104, 99, 102), scanBar(start + 3600, 102, 106, 101, 104)],
    meta: { regularSession: { start, end } } };
  const beforeClose = prepareTradeSnapshot({ ...d, replayAt: end - 1 }, { now: end - 1, step: 3600, replay: true });
  assert.equal(beforeClose.bars.length, 1);
  const atClose = prepareTradeSnapshot({ ...d, replayAt: end }, { now: end, step: 3600, replay: true });
  assert.equal(atClose.bars.length, 2);
  assert.equal(atClose.observation.signalAt, end);
});

test('trade finder can identify a first opening retest on a continuous market', () => {
  const opening = 1_800_000_000 - 1_800_000_000 % 86400;
  const day = Array.from({ length: 6 }, (_, i) => scanBar(opening + i * scanStep, 100, 101, 99.9, 100.8));
  day.push(scanBar(opening + 6 * scanStep, 100.8, 101.7, 100.75, 101.55));
  day.push(scanBar(opening + 7 * scanStep, 101.01, 101.45, 100.99, 101.42, 190));
  const historical = Array.from({ length: 5 }, (_, i) => scanBar(opening - 1800 + i * scanStep, 102, i === 2 ? 106 : 103, 101, 102));
  const data = { bars: [...historical, ...day], continuous: true };
  const options = { now: opening + 8 * scanStep + 5, step: scanStep };
  const result = evaluateTradeScan(data, options);
  assert.equal(result.status, 'match');
  assert.equal(result.setup.kind, 'opening-retest');
  assert.equal(evaluateTradeScan(data, { ...options, costBps: 100 }).status, 'no-setup');
});

test('trade finder reports why a watched market did not qualify without publishing a trade plan', () => {
  const d = scanFixture();
  const options = { now: scanNow, step: scanStep };
  const cost = evaluateTradeScan(d, { ...options, costBps: 100 });
  assert.equal(cost.status, 'no-setup');
  assert.equal(cost.reason, 'low-reward');
  assert.ok(cost.observation.ratio < 3);
  assert.equal(cost.setup, undefined);

  d.bars.at(-1).volume = 115;
  const quiet = evaluateTradeScan(d, options);
  assert.equal(quiet.reason, 'quiet-volume');
  assert.equal(quiet.observation.relativeVolume, 1.15);
  assert.equal(quiet.observation.price, d.bars.at(-1).close);
  assert.equal(quiet.setup, undefined);
});

{
  const now = Date.UTC(2026, 10, 17, 16, 55) / 1000;
  const requests = [];
  const priorController = new AbortController();
  const attributes = new Map();
  const scanLabel = {};
  const spinner = {};
  const progress = { removeAttribute(key) { delete this[key]; } };
  let savedEnabled;
  let renderedRows;
  const finder = Object.assign(Object.create(TradeFinder.prototype), {
    active: true, scanEnabled: true, replayAt: now - 600, controller: priorController,
    results: new Map([['YAHOO:IWM', { status: 'match' }]]), status: {}, doneButton: {}, scanLabel, spinner, progress,
    scanButton: { setAttribute: (key, value) => attributes.set(key, value) },
    renderResults(rows) { renderedRows = rows; },
    save() { savedEnabled = this.scanEnabled; },
    runScan(signal, at) { requests.push({ signal, at }); },
  });
  finder.setReplayTime(now - 300, -5 * 3600, 'YAHOO:IWM');
  finder.setReplayTime(now, -5 * 3600, 'YAHOO:IWM');
  const cleared = finder.results.size === 0;
  const pendingLabel = finder.status.textContent;
  await new Promise((resolve) => setTimeout(resolve, 100));
  test('advancing replay cancels the running scan and scans only the latest clock', () => {
    assert.ok(priorController.signal.aborted);
    assert.ok(cleared);
    assert.match(pendingLabel, /2026-11-17 11:55/);
    assert.deepEqual(requests.map(({ at }) => at), [now]);
    assert.equal(requests[0].signal.aborted, false);
  });
  finder.tf = '5m';
  const pausedResults = finder.results;
  finder.setReplayTime(now, -5 * 3600, 'YAHOO:SPY');
  finder.setReplayTime(now + 60, -5 * 3600, 'YAHOO:QQQ');
  await new Promise((resolve) => setTimeout(resolve, 100));
  test('a chart switch and smaller chart steps keep the in-flight scan for the current strategy candle', () => {
    assert.equal(finder.results, pausedResults);
    assert.equal(finder.replaySymbol, 'YAHOO:QQQ');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].signal.aborted, false);
  });
  finder.results = new Map([['YAHOO:IWM', { status: 'match' }], ['YAHOO:SPY', { status: 'checking' }]]);
  finder.toggleScan();
  finder.setReplayTime(now + 300, -5 * 3600, 'YAHOO:IWM');
  await new Promise((resolve) => setTimeout(resolve, 100));
  test('Scan Off cancels work, keeps finished rows, and prevents replay rescans', () => {
    assert.equal(scanLabel.textContent, 'Scan Off');
    assert.equal(attributes.get('aria-checked'), 'false');
    assert.equal(savedEnabled, false);
    assert.ok(requests[0].signal.aborted);
    assert.equal(requests.length, 1);
    assert.deepEqual(renderedRows, [{ status: 'match' }]);
    assert.ok(spinner.hidden && progress.hidden);
  });
  finder.toggleScan();
  test('Scan On starts scanning the latest replay time', () => {
    assert.equal(scanLabel.textContent, 'Scan On');
    assert.equal(attributes.get('aria-checked'), 'true');
    assert.equal(savedEnabled, true);
    assert.equal(requests.at(-1).at, now + 300);
    assert.equal(requests.at(-1).signal.aborted, false);
    assert.equal(spinner.hidden, false);
    assert.equal(progress.value, undefined);
  });
  test('progress shows the checked count and stops spinning at completion', () => {
    finder.showScanProgress(4, 20);
    assert.deepEqual([progress.value, progress.max, progress.hidden, spinner.hidden], [4, 20, false, false]);
    finder.showScanProgress(20, 20);
    assert.deepEqual([progress.value, progress.hidden, spinner.hidden], [20, false, true]);
  });
  finder.close();
}

{
  const originalFetch = globalThis.fetch;
  const events = [];
  const at = Date.UTC(2026, 10, 17, 16, 55) / 1000;
  const matching = new Set(['SPY', 'IWM']);
  const previous = new Map([...matching].map((ticker) => [`YAHOO:${ticker}`, { status: 'match', setup: {} }]));
  globalThis.fetch = async (url) => {
    const request = new URL(url, 'http://localhost/');
    if (request.pathname === '/api/health') return Response.json({ app: 'wickline' });
    const symbol = request.searchParams.get('symbol');
    events.push(['start', symbol]);
    if (matching.has(symbol)) await new Promise((resolve) => setTimeout(resolve, 10));
    events.push(['complete', symbol]);
    return Response.json({ replayAt: at, meta: { regularSession: null }, bars: [{ time: at - 300 }] });
  };
  try {
    const code = 'already described';
    const finder = Object.assign(Object.create(TradeFinder.prototype), {
      strategyId: 'test', strategies: [{ id: 'test', code }], describedCode: code, group: 'etfs', cost: 2, tf: '5m',
      evaluationCacheKey: JSON.stringify(['', code, 2]), replayEvaluations: new Map([[at - 300, { rows: previous }]]),
      replayOffset: 0, status: {}, gates: [], renderResults() {}, showScanProgress() {},
    });
    await finder.runScan(new AbortController().signal, at);
    const requests = events.length;
    await finder.runScan(new AbortController().signal, at + 60);
    test('a new replay candle finishes matching symbols before others and caches every paused result', () => {
      assert.deepEqual(new Set(events.slice(0, 2).map(([, symbol]) => symbol)), matching);
      assert.ok(events.slice(2, 4).every(([kind, symbol]) => kind === 'complete' && matching.has(symbol)));
      assert.equal(requests, 12);
      assert.equal(events.length, requests);
      assert.ok([...finder.results.values()].every(({ status }) => status === 'closed'));
    });
  } finally { globalThis.fetch = originalFetch; }
}

{
  const fetchOriginal = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    const query = new URL(url, 'http://localhost/').searchParams;
    const at = query.has('at') ? Number(query.get('at')) : null;
    calls.push(at);
    return Response.json({ replayAt: at, bars: [{ time: at ? at - 300 : 0 }] });
  };
  try {
    for (const at of [scanNow, scanNow, scanNow + 300, scanNow, null, null]) {
      const result = await loadTradeSnapshot('YAHOO:REPLAYCACHE', '5m', undefined, at);
      assert.equal(result.replayAt, at);
    }
    test('cached candle snapshots match the exact replay cutoff and live requests refresh', () => {
      assert.deepEqual(calls, [scanNow, scanNow + 300, null, null]);
    });
  } finally {
    globalThis.fetch = fetchOriginal;
  }
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;
