// Keep the filter self-contained so the built-in and the editable template run the same source.
function scanOpeningRangeRetest({ bars, sessionStart, now, signalAt, price: entry, costBps, gate }) {
  const step = 300;
  const openingBars = 3;
  if (signalAt > sessionStart + 2 * 3600 || now - signalAt >= step) return false;
  const session = bars.filter((bar) => bar.time >= sessionStart);
  if (session.length < openingBars + 2 || session.some((bar, i) => bar.time !== sessionStart + i * step)) return false;

  const opening = session.slice(0, openingBars);
  const upper = Math.max(...opening.map((bar) => bar.high));
  const lower = Math.min(...opening.map((bar) => bar.low));
  if (!(upper > lower)) return false;

  // A failed first breakout or first retest ends the setup for this symbol for the session.
  const breakoutIndex = session.findIndex((bar, i) => i >= openingBars && (bar.close > upper || bar.close < lower));
  const signal = session.at(-1);
  const breakout = session[breakoutIndex];
  if (!gate('breakout', null, !!breakout && signal !== breakout && signal.time - breakout.time <= 6 * step)) return false;
  const direction = breakout.close > upper ? 1 : -1;
  const level = direction === 1 ? upper : lower;
  const closeStrength = (bar) => (direction === 1 ? bar.close - bar.low : bar.high - bar.close) / (bar.high - bar.low);
  // Same-time samples account for the normal decline in volume after the opening burst.
  const day = 24 * 3600;
  const priorSlots = bars.filter((bar) => {
    const age = breakout.time - bar.time;
    return age > 0 && age % day === 0 && bar.volume > 0;
  }).slice(-5);
  const volumeSample = priorSlots.length >= 2 ? priorSlots : bars.slice(0, bars.indexOf(breakout)).slice(-12);
  const averageVolume = volumeSample.reduce((sum, bar) => sum + bar.volume, 0) / volumeSample.length;
  const relativeVolume = breakout.volume / averageVolume;
  if (!gate('relativeVolume', relativeVolume, averageVolume > 0 && Number.isFinite(relativeVolume) && relativeVolume >= 1.25)) return false;
  const strength = closeStrength(breakout);
  if (!gate('closeStrength', strength, strength >= 0.65 && direction * (breakout.close - breakout.open) >= 0.45 * (breakout.high - breakout.low))) return false;

  const beforeSignal = bars.slice(-13, -1);
  const typicalRange = beforeSignal.reduce((sum, bar) => sum + bar.high - bar.low, 0) / beforeSignal.length;
  if (!(typicalRange > 0)) return false;
  // Freeze the zone width at the opening range so a later candle cannot redefine the first touch.
  const zone = (upper - lower) * 0.1;
  const retestDistance = (bar) => direction * ((direction === 1 ? bar.low : bar.high) - level);
  const firstTouch = !session.slice(breakoutIndex + 1, -1).some((bar) => retestDistance(bar) <= zone);
  const distance = retestDistance(signal);
  const inZone = distance <= zone && distance >= -2.5 * zone;
  const rejection = closeStrength(signal);
  if (!gate('retest', firstTouch && inZone ? rejection : null, firstTouch && inZone
    && direction * (signal.close - level) > 0 && direction * (signal.close - signal.open) > 0 && rejection >= 0.65)) return false;

  // VWAP uses only the session's completed candles.
  let turnover = 0, volume = 0;
  let validVwap = true;
  for (const [i, bar] of session.entries()) {
    turnover += (bar.high + bar.low + bar.close) / 3 * bar.volume;
    volume += bar.volume;
    if ((i === breakoutIndex || bar === signal) && !(direction * (bar.close - turnover / volume) > 0)) validVwap = false;
  }
  const validEntry = direction * (entry - level) > 0 && Math.abs(entry - signal.close) <= 0.35 * typicalRange;

  const stopAnchor = direction === 1 ? Math.min(signal.low, level) : Math.max(signal.high, level);
  const stop = stopAnchor - direction * typicalRange * 0.1;
  const risk = direction * (entry - stop);
  const cost = entry * costBps / 10000;
  if (!gate('risk', null, validVwap && validEntry && stop > 0
    && risk >= Math.max(0.25 * typicalRange, 2 * cost) && risk <= Math.min(1.25 * typicalRange, entry * 0.01))) return false;

  // Find the nearest opposing swing confirmed by two candles on each side before the signal.
  const history = bars.slice(-577, -1);
  const pivotPrice = direction === 1 ? 'high' : 'low';
  let target = direction === 1 ? Infinity : -Infinity;
  for (let i = 2; i + 2 < history.length; i++) {
    const pivot = history[i][pivotPrice];
    if (direction * (pivot - entry) <= 0 || direction * (pivot - target) >= 0) continue;
    if (history[i + 2].time - history[i - 2].time !== 4 * step) continue;
    const neighbors = [-2, -1, 1, 2].map((offset) => history[i + offset][pivotPrice]);
    if (neighbors.every((price) => direction * (pivot - price) >= 0)
      && neighbors.some((price) => direction * (pivot - price) > 0)) target = pivot;
  }
  const validTarget = Number.isFinite(target) && direction * (target - signal[pivotPrice]) > 0;
  const netR = (direction * (target - entry) - cost) / (risk + cost);
  if (!gate('ratio', validTarget ? netR : null, validTarget && netR >= 3)) return false;

  const score = 35 * Math.min(relativeVolume / 3, 1) + 35 * rejection + 30 * Math.min(netR / 6, 1);
  return { label: 'First opening-range retest', side: direction === 1 ? 'long' : 'short',
    entry, stop, target, score, relativeVolume };
}

export const OPENING_RANGE_RETEST = {
  id: 'builtin:opening-range-retest',
  name: 'Opening Range Retest 3R',
  label: 'Opening Range Retest 3R',
  code: `// 5m candles, first retest of the 15m opening range, 3R minimum after costs.
// Opening-range and volume inspiration: https://ssrn.com/abstract=4729284
screener('Opening Range Retest 3R', { timeframe: '5m', gates: [
  { key: 'breakout', label: 'Breakout', format: 'check' },
  { key: 'relativeVolume', label: 'Rel. vol.', format: 'multiple' },
  { key: 'closeStrength', label: 'Breakout close', format: 'percent' },
  { key: 'retest', label: 'Retest close', format: 'percent' },
  { key: 'risk', label: 'Entry & risk', format: 'check' },
  { key: 'ratio', label: 'Net R', format: 'r' },
] }, ${scanOpeningRangeRetest.toString()});`,
};
