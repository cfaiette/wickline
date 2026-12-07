// Estimate the outcomes of comparable entries using completed candles only.
const WINDOW = 20;
const MIN_SAMPLES = 30;
export const SUGGESTED_STOP_ATR = 1.5;
export const SUGGESTED_TARGET_R = 2;

function trueRange({ high, low }, previous) {
  return Math.max(high - low, Math.abs(high - previous), Math.abs(low - previous));
}

export function suggestTradeLevels(bars, { entry, direction, precision = 2 }) {
  if (!Number.isFinite(entry) || entry <= 0 || ![1, -1].includes(direction) || bars.length <= WINDOW) return null;
  let range = 0;
  for (let i = bars.length - WINDOW; i < bars.length; i++) range += trueRange(bars[i], bars[i - 1].close);
  const atr = range / WINDOW;
  if (!Number.isFinite(atr) || atr <= 0) return null;
  const digits = Math.max(0, Math.min(12, precision));
  const round = (price) => Number(price.toFixed(digits));
  const distance = Math.max(atr * SUGGESTED_STOP_ATR, 10 ** -digits);
  const stop = round(entry - direction * distance);
  const risk = (entry - stop) * direction;
  const target = round(entry + direction * risk * SUGGESTED_TARGET_R);
  if (!(stop > 0 && target > 0 && risk > 0 && (target - entry) * direction > 0) || !Number.isFinite(target)) return null;
  return { stop, target };
}

function contextAt(bars, i, tfSec) {
  let priceVolume = 0, volume = 0, range = 0;
  for (let j = i - WINDOW + 1; j <= i; j++) {
    const { high, low, close, volume: size } = bars[j];
    range += trueRange(bars[j], bars[j - 1].close);
    if (Number.isFinite(size) && size > 0) {
      priceVolume += ((high + low + close) / 3) * size;
      volume += size;
    }
  }
  const atr = range / WINDOW;
  const close = bars[i].close;
  if (!(volume > 0 && atr > 0 && close > 0)) return null;
  const vwap = priceVolume / volume;
  const distance = (close - vwap) / atr;
  return {
    atr,
    volatility: atr / close,
    trend: distance > 0.25 ? 1 : distance < -0.25 ? -1 : 0,
    session: tfSec < 86400 ? Math.floor((bars[i].time % 86400) / 21600) : 0,
  };
}

function outcome(bars, i, horizon, direction, risk, reward, costBps) {
  const entry = bars[i].close;
  const stop = entry - direction * risk;
  const target = entry + direction * reward;
  let exit = bars[i + horizon].close;
  for (let j = i + 1; j <= i + horizon; j++) {
    const { open, low, high } = bars[j];
    if ((open - stop) * direction <= 0) { exit = open; break; }
    if ((open - target) * direction >= 0) { exit = target; break; }
    // With OHLC alone the sequence is unknown if both levels touch. Count the stop first.
    if (((direction === 1 ? low : high) - stop) * direction <= 0) { exit = stop; break; }
    if (((direction === 1 ? high : low) - target) * direction >= 0) { exit = target; break; }
  }
  return ((exit - entry) * direction - entry * costBps / 10000) / risk;
}

function average(values) {
  return values.reduce((total, value) => total + value, 0) / values.length;
}

export function confirmTrade(bars, { entry, stop, target, horizon, costBps, tfSec, direction }) {
  const risk = (entry - stop) * direction;
  const reward = (target - entry) * direction;
  if (![entry, stop, target].every((price) => Number.isFinite(price) && price > 0) ||
      ![1, -1].includes(direction) || !(risk > 0 && reward > 0) ||
      !Number.isInteger(horizon) || horizon < 1 || horizon > 100 ||
      !Number.isFinite(costBps) || costBps < 0 || !Number.isFinite(tfSec) || tfSec <= 0) {
    return { verdict: 'Check trade inputs' };
  }

  const last = bars.length - 1;
  const current = last >= WINDOW ? contextAt(bars, last, tfSec) : null;
  if (!current) return { verdict: 'Insufficient data', count: 0 };

  const results = [];
  for (let i = WINDOW; i + horizon <= last; i++) {
    const prior = contextAt(bars, i, tfSec);
    if (!prior || prior.trend !== current.trend || prior.session !== current.session) continue;
    const ratio = prior.volatility / current.volatility;
    if (ratio < 0.67 || ratio > 1.5) continue;
    const scaledRisk = risk * prior.atr / current.atr;
    const scaledReward = reward * prior.atr / current.atr;
    if (bars[i].close - (direction === 1 ? scaledRisk : scaledReward) <= 0) continue;
    results.push(outcome(bars, i, horizon, direction, scaledRisk, scaledReward, costBps));
    i += horizon - 1;
  }
  const count = results.length;
  if (count < MIN_SAMPLES) return { verdict: 'Insufficient data', count };
  const split = Math.floor(count * 2 / 3);
  const earlyR = average(results.slice(0, split));
  const recentR = average(results.slice(split));
  return {
    verdict: earlyR > 0 && recentR > 0 ? 'Favorable' : 'Unfavorable',
    count,
    winRate: results.filter((value) => value > 0).length / count,
    averageR: average(results),
    recentR,
  };
}
