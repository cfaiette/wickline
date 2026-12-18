// Runs strategy scripts through the real script worker (in Node). Run: npm test
let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ok   ${name}`);
  else { failed++; console.log(`  FAIL ${name} ${detail}`); }
};

// Minimal stand-in for the worker global, then load the worker module.
let reply = null;
globalThis.self = { postMessage: (m) => { reply = m; } };
await import('../public/js/script-worker.js');
const run = (code, n = 400, ctx = {}, fixture = null, inputs = {}) => {
  const data = { time: [], open: [], high: [], low: [], close: [], volume: [] };
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p, c = o * (1 + Math.sin(i / 9) * 0.01 + (i % 7 === 0 ? -0.004 : 0.002));
    data.time.push(1700000000 + i * 3600); data.open.push(o); data.close.push(c);
    data.high.push(Math.max(o, c) * 1.003); data.low.push(Math.min(o, c) * 0.997);
    data.volume.push(i % 23 === 0 ? 6000 : 1000); // occasional volume spikes
    p = c;
  }
  const packed = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, fixture ? Float64Array.from(fixture, (b) => b[k]) : Float64Array.from(v)]));
  self.onmessage({ data: { id: 1, code, data: packed, inputs, ctx: { tfSec: 3600, ...ctx } } });
  return reply;
};

console.log('strategy script');
{
  const r = run(`
    strategy('EMA Cross', { capital: 5000, commission: 0.1 });
    const fast = ta.ema(close, 9), slow = ta.ema(close, 21);
    plot(fast); plot(slow);
    strategy.entry('Long', 'long', ta.crossover(fast, slow));
    strategy.entry('Short', 'short', ta.crossunder(fast, slow));
    strategy.exit({ stopLoss: 3, takeProfit: 6 });
  `);
  check('runs without error', r.ok, r.error);
  const s = r.result?.strategy;
  check('marked as a strategy', r.result?.meta.strategy === true);
  check('has trades', s?.trades.length > 3, `${s?.trades.length}`);
  check('uses the script capital', s?.props.initialCapital === 5000);
  check('uses the script commission', s?.props.commission === 0.1);
  check('equity curve for every bar', s?.equity.length === 400);
  check('net profit equals the sum of trades', Math.abs(s.summary.netProfit - s.trades.reduce((a, t) => a + t.pnl, 0)) < 1e-6);
  check('trades alternate long/short or exit', s.trades.every((t) => ['long', 'short'].includes(t.side)));
}

console.log('property overrides from the tester');
{
  const r = run(`strategy('X'); strategy.entry('L', 'long', ta.crossover(close, ta.sma(close, 20))); strategy.close(null, ta.crossunder(close, ta.sma(close, 20)));`,
    400, { strategy: { initialCapital: 1000, fillOn: 'close' } });
  check('override applied', r.ok && r.result.strategy.props.initialCapital === 1000 && r.result.strategy.props.fillOn === 'close', r.error);
}

console.log('onBar');
{
  const r = run(`
    strategy('Time stop');
    const up = ta.crossover(close, ta.sma(close, 10));
    strategy.onBar((i, s) => {
      if (!s.position.side && up[i]) s.long('L');
      if (s.position.side && s.position.barsInTrade >= 5) s.close();
    });
  `);
  check('runs', r.ok, r.error);
  check('every trade lasts 5–6 bars', r.result.strategy.trades.length > 0 && r.result.strategy.trades.every((t) => t.bars >= 5 && t.bars <= 6),
    JSON.stringify(r.result?.strategy.trades.map((t) => t.bars)));
}

console.log('errors');
{
  const a = run(`strategy.entry('L', 'long', true);`);
  check('strategy.entry before strategy() explains', !a.ok && /call strategy\(/.test(a.error), a.error);
  const b = run(`strategy('X'); strategy.entry('L', 'up', true);`);
  check('bad direction explains', !b.ok && /'long' or 'short'/.test(b.error), b.error);
  const c = run(`strategy('X');\nstrategy.onBar((i, s) => {\n  if (i === 50) s.nope();\n});`);
  check('error inside onBar reports its line', !c.ok && c.line === 3, `${c.error} line=${c.line}`);
}

const dailyRsiFixture = (closes) => closes.map((close, i) => ({
  time: 1700000000 + i * 86400,
  open: close + 3, high: close + 4, low: close - 6, close, volume: 1000,
}));

console.log('daily RSI mean reversion');
{
  const { DAILY_RSI_MEAN_REVERSION: { code } } = await import('../public/js/daily-rsi-mean-reversion.js');
  const { rsi } = await import('../public/js/indicators.js');
  const daily = { tfSec: 86400 };
  const inputs = { in0: 2 };
  const closes = [100, 102, 100, 99, 96, 95, 103];
  const fixture = dailyRsiFixture(closes);
  const evaluated = run(code, 0, daily, fixture, { ...inputs, in3: true });
  const result = evaluated.result;
  const trade = result?.strategy.trades[0];
  check('one long campaign, with the requested close-to-close fills', evaluated.ok && result.strategy.props.fillOn === 'close'
    && result.strategy.trades.length === 1 && trade.side === 'long' && trade.entryIndex === 4 && trade.exitIndex === 6
    && Math.abs(trade.entryPrice - 96 * 1.0002) < 1e-8 && Math.abs(trade.exitPrice - 103 * 0.9998) < 1e-8, evaluated.error);
  check('does not fill on an intraday low through the threshold', fixture[3].low < result?.plots[0].values[3]
    && fixture[3].close > result?.plots[0].values[3] && trade?.entryIndex > 3);
  check('does not trade before a threshold can be calculated from a prior bar', !Number.isFinite(result?.plots[0].values[2]));
  const active = run(code, 0, daily, fixture, inputs);
  check('newest candle cannot exit a trade unless explicitly marked as closed', active.ok
    && active.result.strategy.openTrades.length === 1 && active.result.strategy.trades.length === 0);
  const changed = run(code, 0, daily, dailyRsiFixture([...closes.slice(0, -1), 78]), inputs);
  check('unconfirmed price cannot change the prior-close targets or next-level log', changed.ok
    && changed.result.plots.every((plot, i) => plot.values.at(-1) === active.result.plots[i].values.at(-1))
    && JSON.stringify(changed.result.logs) === JSON.stringify(active.result.logs));
  const nextDay = run(code, 0, daily, dailyRsiFixture([...closes, 95]), inputs);
  check('next-session chart labels match the following session’s precomputed prices', nextDay.ok
    && [0, 1].every((i) => result?.plots[i + 2]?.values.at(-1) === nextDay.result.plots[i].values.at(-1)));
  const thresholds = [30, 50];
  for (let p = 0; p < thresholds.length; p++) {
    const prices = result?.plots[p].values;
    check('inverts Wilder RSI in either direction at ' + thresholds[p], prices && [3, 4, 5, 6].every((i) => {
      const atPrice = rsi([...closes.slice(0, i), prices[i]], 2).at(-1);
      return Math.abs(atPrice - thresholds[p]) < 1e-8;
    }));
  }
  const equalEntry = run(code, 0, daily, dailyRsiFixture([100, 102, 100, 100, 98]), { ...inputs, in1: 50, in2: 75, in3: true });
  check('entry requires RSI strictly below the threshold', equalEntry.ok && equalEntry.result.strategy.openTrades[0]?.entryIndex === 4);
  const invalid = run(code, 0, daily, fixture, { ...inputs, in1: 70, in2: 50 });
  check('rejects inverted thresholds', invalid.ok && !invalid.result.strategy.trades.length && /0 < entry/.test(invalid.result.logs[0]));
  const intraday = run(code, 0, { tfSec: 3600 }, fixture, inputs);
  check('only operates on a daily chart', intraday.ok && !intraday.result.strategy.trades.length
    && !intraday.result.strategy.openTrades.length && /1D chart/.test(intraday.result.logs[0]));
}

console.log('every starter template runs');
{
  // scripts.js expects a browser; give it the two things it touches.
  globalThis.window = { addEventListener() {} };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  const { TEMPLATES } = await import('../public/js/scripts.js');
  const { isScreenerScript, SCREENER_INTERVALS } = await import('../public/js/screener-script.js');
  for (const t of TEMPLATES) {
    if (isScreenerScript(t.code)) {
      const describe = run(t.code, 0, { screenerMode: 'describe' });
      const step = SCREENER_INTERVALS[describe.result?.screener.timeframe];
      const r = run(t.code, 600, { screenerMode: 'scan', market: { step, costBps: 4 } });
      check(t.name, describe.ok && r.ok, describe.error ?? r.error);
      continue;
    }
    const r = t.id === 'builtin:daily-rsi-mean-reversion'
      ? run(t.code, 0, { tfSec: 86400 }, dailyRsiFixture([
        ...Array.from({ length: 16 }, (_, i) => 100 - i),
        115, 116,
      ]))
      : run(t.code, 600);
    const s = r.result?.strategy;
    const output = r.ok && (r.result.plots.length > 0 || r.result.markers.length > 0);
    check(`${t.name}`, output && (!s || s.trades.length + s.openTrades.length > 0),
      r.ok ? `plots=${r.result.plots.length} markers=${r.result.markers.length} trades=${s?.trades.length}` : r.error);
  }
}

console.log('screener strategies');
{
  const { sanitizeResult } = await import('../public/js/script-sanitize.js');
  const { isScreenerScript } = await import('../public/js/screener-script.js');
  const code = `screener('Test', { timeframe: '1h' }, ({ bars, symbol, group }) => {
    if (symbol !== 'YAHOO:SPY' || group !== 'etfs') return false;
    const entry = bars.at(-1).close;
    return { side: 'long', entry, stop: entry - 1, target: entry + 4, score: 70 };
  });`;
  const describe = run(code, 0, { screenerMode: 'describe' });
  check('reads timeframe without invoking filter', describe.result?.screener.timeframe === '1h' && !describe.result.screener.scan);
  const market = { symbol: 'YAHOO:SPY', group: 'etfs', step: 3600, costBps: 4 };
  const scan = run(code, 12, { screenerMode: 'scan', market });
  const setup = scan.ok && sanitizeResult(scan.result, { bars: 12 }).screener.scan.setup;
  check('returns a ranked setup with Net R after costs', setup?.direction === 1 && setup.ratio > 3 && setup.ratio < 4 && setup.score === 70);
  check('filters the market', run(code, 12, { screenerMode: 'scan', market: { ...market, group: 'us' } }).result?.screener.scan.status === 'no-setup');
  const boolean = run("screener('Boolean', { timeframe: '1h' }, () => true)", 12, { screenerMode: 'scan', market });
  check('accepts a match without trade levels', boolean.result?.screener.scan.status === 'match' && !('entry' in boolean.result.screener.scan.setup));
  check('rejects timeframe mismatches', !run(code, 12, { screenerMode: 'scan', market: { ...market, step: 300 } }).ok);
  check('rejects unsupported timeframes', !run(code.replace('1h', '1D'), 0, { screenerMode: 'describe' }).ok);
  check('rejects invalid trade levels', !run(code.replace('entry + 4', 'entry - 4'), 12, { screenerMode: 'scan', market }).ok);
  check('rejects screener scripts on charts', /run in Trade Finder/.test(run(code).error));
  check('ignores declarations in comments and strings', !isScreenerScript("/*\nscreener('Comment');\n*/\nconst x = `\nscreener('String');\n`"));
  const gated = `screener('Gated', { timeframe: '1h', gates: [
    { key: 'volume', label: 'Volume' }, { key: 'strength', label: 'Strength', format: 'percent' },
  ] }, ({ gate }) => gate('volume', 1.3, true) && gate('strength', 0.55, false));`;
  const gatedScan = run(gated, 12, { screenerMode: 'scan', market });
  const gateResult = gatedScan.ok && sanitizeResult(gatedScan.result, { bars: 12 }).screener;
  check('reports ordered columns and a failed gate on a non-match', gateResult?.gates[1]?.label === 'Strength'
    && gateResult?.scan.status === 'no-setup' && gateResult.scan.gates[0]?.passed === true
    && gateResult.scan.gates[1]?.value === 0.55 && gateResult.scan.gates[1]?.passed === false);
  check('rejects an out-of-order gate', !run(gated.replace("gate('volume'", "gate('strength'"), 12, { screenerMode: 'scan', market }).ok);
  check('rejects a match that skips a declared gate', !run(gated.replace(" && gate('strength', 0.55, false)", ''), 12, { screenerMode: 'scan', market }).ok);
}

console.log('price-only opening range and breakout');
{
  const { DEFAULT_SCREENER, PRICE_ONLY_SCREENER } = await import('../public/js/screener-script.js');
  const { sanitizeResult } = await import('../public/js/script-sanitize.js');
  const start = 1_800_028_800;
  const bar = (time, open, high, low, close, volume) => ({ time, open, high, low, close, volume });
  const history = Array.from({ length: 5 }, (_, i) => bar(start - 86400 + i * 300, 101, i === 2 ? 106 : 102, 99, 101, 100));
  const session = Array.from({ length: 12 }, (_, i) => bar(start + i * 300, 100.2, 100.9, 100, 100.5, 100));
  const bars = [...history, ...session, bar(start + 3600, 100.8, 101.4, 100.7, 101.35, 40)];
  const signalAt = start + 3900;
  const market = { symbol: 'YAHOO:SPY', group: 'etfs', step: 300, sessionStart: start, now: signalAt, signalAt,
    price: 101.35, costBps: 4 };
  const evaluate = (strategy, fixture, current = market) => {
    const result = run(strategy.code, 0, { screenerMode: 'scan', market: current }, fixture);
    return result.ok ? sanitizeResult(result.result, { bars: fixture.length }).screener : null;
  };
  const original = evaluate(DEFAULT_SCREENER, bars);
  const priceOnly = evaluate(PRICE_ONLY_SCREENER, bars);
  const noVolume = evaluate(PRICE_ONLY_SCREENER, bars.map(({ volume, ...candle }) => candle));
  const highCost = evaluate(PRICE_ONLY_SCREENER, bars, { ...market, costBps: 100 });
  check('low volume still fails the original strategy', original?.scan.reason === 'quiet-volume');
  check('price-only strategy passes the four price gates on a quiet breakout', priceOnly?.useRelativeVolume === false
    && priceOnly.scan.status === 'match' && priceOnly.gates.length === 4 && priceOnly.scan.gates.every((gate) => gate.passed));
  check('missing volume leaves the price-only score and trade levels identical', priceOnly?.scan.status === 'match'
    && JSON.stringify(noVolume?.scan) === JSON.stringify(priceOnly.scan));
  check('price-only strategy still requires 3R after costs', highCost?.scan.reason === 'low-reward'
    && highCost.scan.gates.at(-1)?.key === 'ratio' && highCost.scan.gates.at(-1)?.passed === false);
}

console.log('opening-range retest');
{
  const { OPENING_RANGE_RETEST } = await import('../public/js/opening-range-retest.js');
  const { sanitizeResult } = await import('../public/js/script-sanitize.js');
  const start = 1_800_028_800;
  const candle = (time, open, high, low, close, volume = 100) => ({ time, open, high, low, close, volume });
  const prior = Array.from({ length: 10 }, (_, i) => candle(start - 86400 + i * 300, 100, i === 4 ? 101.9 : 100.3, 99.8, 100.1));
  const bars = [...prior,
    candle(start, 100, 100.4, 99.7, 100.1), candle(start + 300, 100.1, 100.3, 99.9, 100.15),
    candle(start + 600, 100.15, 100.4, 100, 100.3), candle(start + 900, 100.3, 100.85, 100.29, 100.8, 200),
    candle(start + 1200, 100.46, 100.63, 100.39, 100.59),
  ];
  const evaluate = (fixture, { entry = fixture.at(-1).close, costBps = 4 } = {}) => {
    const signalAt = fixture.at(-1).time + 300;
    const market = { step: 300, now: signalAt, signalAt, sessionStart: start, price: entry, costBps };
    const r = run(OPENING_RANGE_RETEST.code, 0, { screenerMode: 'scan', market }, fixture);
    return r.ok ? sanitizeResult(r.result, { bars: fixture.length }).screener.scan : { status: r.error };
  };
  const long = evaluate(bars);
  check('first confirmed long retest has at least 3R net to prior swing', long.setup?.direction === 1 && long.setup.target === 101.9
    && long.setup.stop < 100.39 && long.setup.ratio >= 3, long.status);
  const short = evaluate(bars.map((b) => candle(b.time, 200 - b.open, 200 - b.low, 200 - b.high, 200 - b.close, b.volume)));
  check('short retest mirrors the long rules', short.setup?.direction === -1 && Math.abs(short.setup.target - 98.1) < 1e-6
    && short.setup.stop > 99.61 && short.setup.ratio >= 3, short.status);
  check('rejects weak breakout volume', evaluate(bars.map((b) => b.time === start + 900 ? { ...b, volume: 100 } : b)).status === 'no-setup');
  const sameTime = [candle(start - 2 * 86400 + 900, 100, 100.3, 99.8, 100.1),
    ...bars.map((b) => b.time < start + 900 && b.time !== start - 86400 + 900 ? { ...b, volume: 400 } : b)];
  check('uses comparable prior volume when opening volume is elevated', evaluate(sameTime).setup?.relativeVolume === 2);
  check('rejects a second retest', evaluate([...bars, { ...bars.at(-1), time: start + 1500 }]).status === 'no-setup');
  check('rejects chasing a retest', evaluate(bars, { entry: 100.9 }).status === 'no-setup');
  check('rejects a nearer opposing swing without enough room', evaluate(bars.map((b) => b.high === 101.9 ? { ...b, high: 101.2 } : b)).status === 'no-setup');
  const nearThreeR = bars.map((b) => b.high === 101.9 ? { ...b, high: 101.57 } : b);
  check('applies the 3R minimum after costs', evaluate(nearThreeR).setup?.ratio >= 3
    && evaluate(nearThreeR, { costBps: 10 }).status === 'no-setup');
}

console.log('break & retest signals');
{
  const { BREAK_RETEST_SCREENER } = await import('../public/js/break-retest.js');
  const { INDICATORS, defaultParams } = await import('../public/js/indicators.js');
  const { sanitizeResult } = await import('../public/js/script-sanitize.js');
  const candle = (i, open = 94, high = 95, low = 93, close = 94) => ({ time: 1700000000 + i * 300, open, high, low, close, volume: 0 });
  const bars = Array.from({ length: 25 }, (_, i) => candle(i));
  bars[17].high = 125;
  bars[21].high = 100;
  bars[24] = candle(24, 96, 102, 95, 101.8);
  const evaluate = (fixture) => {
    const market = { step: 300, signalAt: fixture.at(-1).time + 300, costBps: 2 };
    const result = run(BREAK_RETEST_SCREENER.code, 0, { screenerMode: 'scan', market }, fixture);
    return result.ok ? sanitizeResult(result.result, { bars: fixture.length }).screener.scan : { status: result.error };
  };
  const watch = evaluate(bars);
  check('a completed breakout is a watch row, without a trade entry', watch.status === 'no-setup'
    && watch.observation?.watchLabel === 'Long · Awaiting retest' && !watch.setup && watch.gates[1]?.passed === false, watch.status);
  bars.push(candle(25, 100.5, 102.5, 99.8, 102.2));
  const setup = evaluate(bars).setup;
  const chart = INDICATORS.breakRetest.calc(bars, defaultParams('breakRetest')).activeSetup;
  check('the confirmation matches the chart indicator', setup?.entry === chart?.entry && setup?.stop === chart?.stop
    && setup?.target === chart?.target && setup?.label === 'Confirmed this bar');
  const next = [candle(26, 102, 104, 101, 103.8), candle(27, 103.8, 104, 103, 103.5), candle(28, 103.5, 104, 103, 103.6)];
  const recent = evaluate([...bars, ...next.slice(0, 2)]).setup;
  check('the signal keeps its original close time for the next two bars', recent?.label === 'Confirmed 2 bars ago'
    && recent?.signalAt === bars.at(-1).time + 300);
  check('the confirmation disappears after the three-bar window', !evaluate([...bars, ...next]).setup);
  check('a target already reached is no longer an active match', !evaluate([...bars, candle(26, 103, 126, 101, 110)]).setup);
}

console.log('every community script runs');
{
  const { readdirSync, readFileSync } = await import('node:fs');
  const dir = new URL('../community/scripts/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const r = run(readFileSync(new URL(f, dir), 'utf8'), 600);
    check(f, r.ok && (r.result.plots.length > 0 || r.result.markers.length > 0), r.error);
  }
}

console.log('limits are errors in the worker, not silent cuts later');
{
  const a = run(`indicator('Many'); for (let k = 0; k < 65; k++) plot(close);`);
  check('more than 64 plots', !a.ok && /at most 64 plots/.test(a.error), a.error);
  const b = run(`indicator('Long text'); input('Note', 'x'.repeat(1001));`);
  check('a text setting longer than 1000 characters', !b.ok && /at most 1000 characters/.test(b.error), b.error);
  const c = run(`indicator('Levels'); for (let k = 0; k < 51; k++) hline(k);`);
  check('more than 50 levels', !c.ok && /at most 50 levels/.test(c.error), c.error);
  const d = run(`indicator('Fill'); const a = plot(close); fill(a, 'p5');`);
  check('a fill to a plot that doesn\'t exist', !d.ok && /fill\(\)/.test(d.error), d.error);
  const e = run(`indicator('Colors'); plot(close, { color: ['red', 'blue'] });`, 50);
  check('a short per-bar colour list is padded to one per bar', e.ok && e.result.plots[0].colors.length === 50 && e.result.plots[0].colors[2] === null, e.error);
  const f = run(`indicator('Frozen'); let msg = ''; try { ta.ema = () => 0; } catch (err) { msg = err.name; } log(msg, Object.isFrozen(ta), Object.isFrozen(ta.sma)); plot(close);`);
  check('the ta library is frozen', f.ok && f.result.logs[0] === 'TypeError true true', f.result?.logs[0] ?? f.error);
}

console.log('each script runs in its own worker');
{
  // A Web Worker for Node: a worker thread with a browser-like `self` (postMessage, addEventListener…),
  // so the app's real engine (scripts.js) and worker (script-worker.js) run as they do in the app.
  const { Worker: ThreadWorker } = await import('node:worker_threads');
  const BOOT = `
    const { parentPort, workerData } = require('node:worker_threads');
    const target = new EventTarget();
    const dispatch = target.dispatchEvent.bind(target);
    Object.assign(globalThis, {
      self: globalThis,
      postMessage: (m, transfer) => parentPort.postMessage(m, transfer),
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: dispatch,
      close: () => process.exit(0),
    });
    let ready = false;
    const queued = [];
    const deliver = (data) => dispatch(new MessageEvent('message', { data }));
    parentPort.on('message', (data) => (ready ? deliver(data) : queued.push(data)));
    import(workerData.url).then(() => { ready = true; queued.splice(0).forEach(deliver); });`;
  let spawned = 0;
  globalThis.Worker = class {
    constructor(url) {
      spawned++;
      this.thread = new ThreadWorker(BOOT, { eval: true, workerData: { url: String(url) } });
      this.thread.on('message', (data) => this.onmessage?.({ data }));
      this.thread.on('error', (e) => this.onerror?.({ message: e.message, preventDefault() {} }));
    }
    postMessage(m, transfer) { this.thread.postMessage(m, transfer); }
    terminate() { this.thread.terminate(); }
  };
  const { engine } = await import('../public/js/scripts.js');
  const bars = Array.from({ length: 300 }, (_, i) => ({ time: 1700000000 + i * 3600, open: 100 + i, high: 101 + i, low: 99 + i, close: 100 + i, volume: 1000 }));
  const settle = (p) => p.then((r) => ({ ok: true, r }), (e) => ({ ok: false, e }));

  // A hostile script: looks for a way out, then breaks built-ins for everyone in its worker.
  const evil = await settle(engine().run(`indicator('Evil');
    const g = (() => {}).constructor('return this')();
    log(['postMessage', 'addEventListener', 'removeEventListener', 'dispatchEvent', 'onmessage', 'close', 'fetch', 'importScripts']
      .map((k) => typeof g[k]).join(' '));
    try { g.onmessage = () => {}; } catch { /* read-only */ }
    plot(close);
    Array.prototype.push = function () { return 0; };
    Array.prototype.map = function () { return []; };
    Math.max = () => 42;`, bars, {}, { tfSec: 3600 }, 'evil'));
  check('a script can\'t reach messaging, events or the network', evil.ok
    && evil.r.logs[0] === 'undefined undefined undefined undefined undefined undefined undefined undefined', evil.ok ? evil.r.logs[0] : evil.e.message);

  const good = await settle(engine().run(`indicator('Good');
    const a = []; a.push(1);
    plot(ta.ema(close, 5)); plot(max(close, 0)); plot(close.map(() => a.length));`, bars, {}, { tfSec: 3600 }, 'good'));
  const v = good.ok && good.r.plots.map((p) => p.values[299]);
  check('another script\'s built-ins are untouched', good.ok && good.r.plots.length === 3 && v[1] === 399 && v[2] === 1 && Math.abs(v[0] - 397) < 1,
    good.ok ? JSON.stringify(v) : good.e.message);

  // Sanity check that the hostile change really happened (in its own worker only): with `push`
  // broken there, its next run can't even record a plot.
  const again = await settle(engine().run(`indicator('Evil 2'); plot(close);`, bars, {}, { tfSec: 3600 }, 'evil'));
  check('...while the hostile script\'s own worker keeps its change', again.ok && again.r.plots.length === 0,
    again.ok ? `${again.r.plots.length} plots` : again.e.message);

  // One script stuck in a loop doesn't hold up another one.
  const t0 = performance.now();
  const stuck = settle(engine().run(`indicator('Loop'); for (;;) {}`, bars, {}, {}, 'loop'));
  const quick = await settle(engine().run(`indicator('Quick'); plot(close);`, bars, {}, {}, 'quick'));
  const quickMs = performance.now() - t0;
  check('a script stuck in a loop doesn\'t hold up the others', quick.ok && quickMs < 2000, `${quickMs.toFixed(0)} ms`);
  const loop = await stuck;
  check('...and is stopped after 3 seconds', !loop.ok && /^Stopped/.test(loop.e.message), loop.ok ? 'ran' : loop.e.message);
  const after = await settle(engine().run(`indicator('Loop'); plot(close);`, bars, {}, {}, 'loop'));
  check('...after which its worker is restarted', after.ok);

  check('runs of the same script share one worker', spawned === 5, `${spawned} workers started`); // evil, good, loop, quick, loop again
  const bad = await settle(engine().run(`indicator('Bad'); plot(close);`, bars.slice(0, 10), {}, {}, 'bad'));
  check('results are checked against the bars that were sent', bad.ok && bad.r.plots[0].values.length === 10);
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
