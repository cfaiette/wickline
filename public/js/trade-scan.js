// Closed-candle screening. All timestamps used here are UTC seconds.
const DAY = 86400;
const LOOKBACK = 12;
export const OPENING_RANGE_MIN_CANDLES = 4;
const MAX_QUOTE_AGE = 120;

function setupAt(bars, sessionStart, step, direction) {
  const signal = bars.at(-1);
  const history = bars.slice(0, -1);
  const nearEdge = (b) => direction > 0 ? b.high : b.low;
  const wick = (b) => direction > 0 ? b.low : b.high;
  const extreme = (rows) => (direction > 0 ? Math.max : Math.min)(...rows.map(nearEdge));
  const opening = history.filter((b) => b.time < sessionStart + 1800);
  if (opening.length === 1800 / step && bars.every((b, i) => b.time === sessionStart + i * step)) {
    const edge = extreme(opening);
    const firstBreak = history.findIndex((b) => b.time >= sessionStart + 1800 && direction * (b.close - edge) > 0);
    if (firstBreak >= 0 && history.length - firstBreak <= 6 && direction * (signal.close - edge) > 0
      && direction * (wick(signal) - edge) <= 0
      && history.slice(firstBreak + 1).every((b) => direction * (wick(b) - edge) > 0)) {
      return { kind: 'opening-retest', level: edge };
    }
  }
  if (history.length < LOOKBACK) return null;
  const level = extreme(history.slice(-LOOKBACK));
  return direction * (signal.close - level) > 0 ? { kind: 'range-break', level } : null;
}

function nearestLevel(history, entry, direction, step) {
  let level = direction > 0 ? Infinity : -Infinity;
  const price = direction > 0 ? 'high' : 'low';
  for (let i = 2; i + 2 < history.length; i++) {
    const b = history[i];
    const pivot = b[price];
    if (direction * (pivot - entry) <= 0 || direction * (pivot - level) >= 0) continue;
    if (history[i + 2].time - history[i - 2].time !== step * 4) continue;
    if ([-2, -1, 1, 2].every((j) => direction * (pivot - history[i + j][price]) >= 0)) level = pivot;
  }
  return level;
}

export function prepareTradeSnapshot(snapshot, { now, step, costBps = 4, replay = false }) {
  const meta = snapshot.meta ?? {};
  const continuous = snapshot.continuous === true;
  const session = continuous ? { start: Math.floor(now / DAY) * DAY, end: Infinity } : meta.regularSession;
  if (replay && snapshot.replayAt !== now) return { status: 'unavailable', reason: 'replay-unconfirmed' };
  if (replay && !snapshot.bars?.length) return { status: 'unavailable', reason: 'replay-no-history' };
  if (replay && !continuous && session === null) return { status: 'closed' };
  if (!session || !Number.isFinite(session.start) || !(session.end > session.start)) {
    return { status: 'unavailable', ...(replay ? { reason: 'replay-no-session' } : {}) };
  }
  if (now < session.start || (replay ? now > session.end : now >= session.end)) return { status: 'closed' };
  if (!replay) {
    if (Number(meta.dataDelayMinutes) > 0) return { status: 'delayed' };
    if (!continuous && !Number.isFinite(meta.quoteTime)) return { status: 'unavailable' };
    if (!continuous && (meta.quoteTime > now || now - meta.quoteTime > MAX_QUOTE_AGE)) return { status: 'stale' };
  }

  const offset = Number.isFinite(meta.tzOffset) ? meta.tzOffset : 0;
  if (!Array.isArray(snapshot.bars)) return { status: 'unavailable' };
  const bars = snapshot.bars.map((b) => ({ ...b, time: b.time - offset }))
    .filter((b) => Number.isFinite(b.time) && b.time <= now && [b.open, b.high, b.low, b.close].every((v) => Number.isFinite(v) && v > 0));
  const closeAt = (bar) => replay && bar.time >= session.start && bar.time < session.end
    ? Math.min(bar.time + step, session.end) : bar.time + step;
  const completed = bars.filter((b) => closeAt(b) <= now);
  const signal = completed.at(-1);
  if (now < Math.min(session.start + step, session.end) && (!signal || signal.time < session.start)) {
    return { status: 'warming', reason: 'first-candle' };
  }
  if (!signal || signal.time < session.start || now - closeAt(signal) > step + 45) return { status: 'stale' };

  const forming = !replay && bars.at(-1).time > signal.time ? bars.at(-1) : null;
  const quote = !replay && meta.quoteTime >= signal.time + step && meta.quoteTime <= now && Number.isFinite(meta.price) && meta.price > 0;
  const signalAt = closeAt(signal);
  return {
    bars: completed,
    market: { now, step, costBps, sessionStart: session.start, precision: meta.precision, forming, signalAt,
      price: quote ? meta.price : forming?.close ?? signal.close },
    observation: { price: signal.close, precision: meta.precision, signalAt },
  };
}

/** A score ranks observable setup features. It has no calibration as a win probability. */
export function evaluateOpeningRange(bars, { now, step, costBps, sessionStart, precision, forming, signalAt, price: entry },
  gate = (_key, _value, passed) => passed, useRelativeVolume = true) {
  const signal = bars.at(-1);
  const current = bars.filter((b) => b.time >= sessionStart);
  const sample = current.slice(-LOOKBACK - 1);
  const observation = { price: signal.close, precision, signalAt };
  if (sample.length < OPENING_RANGE_MIN_CANDLES && now < sessionStart + OPENING_RANGE_MIN_CANDLES * step) {
    return { status: 'warming', reason: 'opening-warmup', observation: { ...observation, completedCandles: sample.length } };
  }
  if (sample.length < OPENING_RANGE_MIN_CANDLES || sample.some((b, i) => b.time !== signal.time - (sample.length - 1 - i) * step)) {
    return { status: 'warming', reason: 'candle-gap', observation };
  }
  const skip = (reason) => ({ status: 'no-setup', reason, observation });
  let relativeVolume;
  if (useRelativeVolume) {
    const averageVolume = sample.slice(0, -1).reduce((sum, b) => sum + (Number.isFinite(b.volume) ? Math.max(0, b.volume) : 0), 0) / (sample.length - 1);
    relativeVolume = signal.volume / averageVolume;
    if (Number.isFinite(relativeVolume)) observation.relativeVolume = relativeVolume;
    const hasVolume = averageVolume > 0 && Number.isFinite(relativeVolume);
    if (!gate('relativeVolume', hasVolume ? relativeVolume : null, hasVolume && relativeVolume >= 1.25)) {
      return skip(hasVolume ? 'quiet-volume' : 'no-volume');
    }
  }
  const width = signal.high - signal.low;
  const direction = Math.sign(signal.close - signal.open);
  const strength = (direction > 0 ? signal.close - signal.low : signal.high - signal.close) / width;
  if (!gate('closeStrength', direction && width > 0 ? strength : null, direction !== 0 && width > 0 && strength >= 0.65)) return skip('weak-close');
  const setup = setupAt(current, sessionStart, step, direction);
  if (!gate('breakout', null, !!setup)) return skip('no-break');

  const stop = (direction > 0 ? signal.low : signal.high) - direction * signal.close * 0.0002;
  const target = nearestLevel(bars.slice(-181, -1), entry, direction, step);
  const risk = direction * (entry - stop);
  const cost = entry * costBps / 10000;
  const reward = direction * (target - entry) - cost;
  const ratio = reward / (risk + cost);
  const moved = forming && (direction > 0 ? forming.low <= stop || forming.high >= target : forming.high >= stop || forming.low <= target);
  const validEntry = !moved && direction * (entry - setup.level) > 0;
  if (!gate('risk', null, validEntry && stop > 0 && risk > 0 && risk <= entry * 0.01)) {
    return skip(validEntry ? 'stop-distance' : 'invalidated');
  }
  const hasTarget = Number.isFinite(target);
  if (!gate('ratio', hasTarget ? ratio : null, hasTarget && ratio >= 3)) {
    if (!hasTarget) return skip('no-target');
    observation.ratio = ratio;
    return skip('low-reward');
  }

  const priceScore = strength * 25 + Math.min(ratio / 6, 1) * 25 + (1 - Math.min((now - signalAt) / step, 1)) * 10;
  const score = Math.round(useRelativeVolume ? priceScore + Math.min(relativeVolume / 3, 1) * 40 : priceScore * 100 / 60);
  return { status: 'match', setup: { ...setup, direction, entry, stop, target, ratio, score, signalAt, precision,
    ...(useRelativeVolume ? { relativeVolume } : {}) } };
}

export function evaluateTradeScan(snapshot, options) {
  const prepared = prepareTradeSnapshot(snapshot, options);
  return prepared.status ? prepared : evaluateOpeningRange(prepared.bars, prepared.market);
}
