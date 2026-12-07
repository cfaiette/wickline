/** Detect a breakout and a confirmed retest using only information known at each candle. */
export function breakRetest(bars, ranges, { lookback, retestBars, minR, costBps, showSwingHistory, confirmationMode }, closedLength) {
  const strict = confirmationMode === 'Strict';
  const out = Object.fromEntries(['support', 'resistance', 'long', 'short', 'stop', 'target', 'netR']
    .map((key) => [key, new Array(bars.length).fill(NaN)]));
  out.activeSetup = null;
  const pivots = [];
  let pending = null;
  for (let i = 5; i < closedLength; i++) {
    // A pivot requires two bars to its right, both closed before the current candle.
    const j = i - 3;
    const neighbors = [j - 2, j - 1, j + 1, j + 2];
    for (const [direction, key] of [[1, 'high'], [-1, 'low']]) {
      const price = bars[j][key];
      if (neighbors.every((k) => direction * (price - bars[k][key]) >= 0)
        && neighbors.some((k) => direction * (price - bars[k][key]) > 0)) pivots.push({ index: j, direction, price });
    }
    while (pivots.length && i - pivots[0].index > lookback) pivots.shift();
    const { open, high, low, close } = bars[i];
    let support = -Infinity, resistance = Infinity;
    for (const pivot of pivots) {
      if (pivot.direction === -1 && pivot.price <= close) support = Math.max(support, pivot.price);
      if (pivot.direction === 1 && pivot.price >= close) resistance = Math.min(resistance, pivot.price);
    }
    out.support[i] = Number.isFinite(support) ? support : NaN;
    out.resistance[i] = Number.isFinite(resistance) ? resistance : NaN;
    const active = out.activeSetup;
    if (active && (active.direction === 1 ? low <= active.stop || high >= active.target : high >= active.stop || low <= active.target)) {
      out.activeSetup = null;
    }
    const atr = ranges[i - 1];
    if (!(atr > 0 && high > low && close > 0)) continue;
    const strong = (d) => d * (close - open) > 0 && (d === 1 ? close - low : high - close) >= (high - low) * 0.65;

    if (pending) {
      const { direction: d, level, zone, breakout, retest } = pending;
      let confirmed = false;
      if (i - breakout > retestBars || d * (close - level) <= 0 || (retest && i - retest.index > 3)) {
        pending = null;
      } else if (!retest) {
        const touch = d * ((d === 1 ? low : high) - level);
        if (touch <= zone) {
          if (touch >= -2 * zone && strong(d)) {
            pending.retest = { index: i, high, low };
            confirmed = !strict;
          } else pending = null;
        }
      } else if (d === 1 ? low < retest.low : high > retest.high) {
        pending = null;
      } else if (strong(d) && d * (close - (d === 1 ? retest.high : retest.low)) > 0) {
        confirmed = true;
      }
      if (confirmed) {
        const touch = pending.retest;
        const stop = (d === 1 ? Math.min(level, touch.low) : Math.max(level, touch.high)) - d * zone * 0.5;
        const risk = d * (close - stop);
        const cost = close * costBps / 10000;
        let target = d * Infinity;
        for (const pivot of pivots) {
          if (pivot.direction === d && d * (pivot.price - close) > 0 && d * (pivot.price - target) < 0) target = pivot.price;
        }
        const netR = (d * (target - close) - cost) / (risk + cost);
        if (Number.isFinite(target) && d * (target - (d === 1 ? high : low)) > 0 && stop > 0
          && risk > 0 && netR >= minR) {
          out[d === 1 ? 'long' : 'short'][i] = close;
          out.stop[i] = stop;
          out.target[i] = target;
          out.netR[i] = netR;
          out.activeSetup = { direction: d, entry: close, stop, target, index: i, netR };
          pending = null;
          continue;
        }
        // A retest that falls short can still be evaluated on its follow-through candle.
        if (retest) { pending = null; continue; }
      }
      if (pending) {
        out[d === 1 ? 'support' : 'resistance'][i] = level;
        continue;
      }
    }

    const previous = bars[i - 1].close;
    const direction = Math.sign(close - previous);
    if (!direction || !strong(direction)) continue;
    let level = -direction * Infinity;
    for (const pivot of pivots) {
      if (pivot.direction === direction && direction * (previous - pivot.price) <= 0
        && direction * (close - pivot.price) >= atr * 0.15 && direction * (pivot.price - level) > 0) level = pivot.price;
    }
    if (Number.isFinite(level)) {
      pending = { direction, level, breakout: i, zone: atr * (strict ? 0.15 : 0.25) };
      out[direction === 1 ? 'support' : 'resistance'][i] = level;
    }
  }
  const last = closedLength - 1;
  out.pendingSetup = pending && last - pending.breakout <= retestBars
    && (!pending.retest || last - pending.retest.index <= 3) ? pending : null;
  out.currentLevels = { support: out.support[last], resistance: out.resistance[last] };
  if (!showSwingHistory) {
    out.support.fill(NaN);
    out.resistance.fill(NaN);
  }
  return out;
}
export const BREAK_RETEST_DEFAULTS = Object.freeze({
  lookback: 80, retestBars: 8, minR: 2, costBps: 2, confirmationMode: 'Balanced', showSwingHistory: false,
});


export const BREAK_RETEST_SCREENER = {
  id: 'builtin:break-retest-signals',
  name: 'Break & Retest Signals',
  label: 'Break & Retest Signals',
  code: `const detect = ${breakRetest.toString()};
const settings = ${JSON.stringify(BREAK_RETEST_DEFAULTS)};
screener('Break & Retest Signals', { timeframe: '5m', useRelativeVolume: false, gates: [
  { key: 'breakout', label: 'Breakout', format: 'check' },
  { key: 'confirmation', label: 'Signal confirmed', format: 'check' },
] }, ({ bars, step, costBps, gate }) => {
  const { activeSetup, pendingSetup } = detect(bars, ta.atr(14), { ...settings, costBps }, bars.length);
  const last = bars.length - 1;
  const elapsed = (i) => bars[last].time - bars[i].time;
  const recent = activeSetup && last - activeSetup.index < 3 && elapsed(activeSetup.index) <= 2 * step;
  const pending = pendingSetup && elapsed(pendingSetup.breakout) <= settings.retestBars * step;
  if (!gate('breakout', null, !!(recent || pending))) return false;
  if (!gate('confirmation', null, !!recent)) {
    const side = pendingSetup.direction === 1 ? 'Long' : 'Short';
    const stage = pendingSetup.retest ? 'Awaiting follow-through' : 'Awaiting retest';
    return { watch: true, label: side + ' · ' + stage };
  }
  const { direction, entry, stop, target, index } = activeSetup;
  const age = last - index;
  return { side: direction === 1 ? 'long' : 'short', entry, stop, target, signalBar: index,
    label: age === 0 ? 'Confirmed this bar' : 'Confirmed ' + age + (age === 1 ? ' bar ago' : ' bars ago'), score: 100 - age * 20 };
});`,
};
