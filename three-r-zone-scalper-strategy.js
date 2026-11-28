// Wickline backtest script for 5m and 15m. Use regular-session candles or set the
// opening time for overnight markets. The 3R check uses modeled round-trip costs.
strategy('3R Opening Breakout & Zones', {
  fillOn: 'open', pyramiding: 1, commission: 0.01, slippage: 0.01,
});

const riskPercent = Math.max(0.025, Math.min(0.2, input('Equity risk per entry (%)', 0.10,
  { min: 0.025, max: 0.2, step: 0.025 })));
const allowShorts = input('Allow shorts', true);
const sessionInput = input('Session start (chart HH:MM)', '').trim();
const openingMinutes = input('Opening range (minutes)', '30', { options: ['15', '30'] }) === '15' ? 15 : 30;
const holdMinutes = input('Maximum hold (minutes)', '60', { options: ['30', '60'] }) === '30' ? 30 : 60;
const requireVolume = input('Require above-average volume', false);
const flatSetting = input('Flatten after open (minutes)', 180, { min: 120, max: 1425, step: 15 });
const zoneMinutes = Number(input('Zone timeframe (minutes)', '15', { options: ['15', '30', '60'] }));
const tradeOpeningRetest = input('Trade first opening-range retest', true);

const barSeconds = timeframe.seconds;
const barMinutes = barSeconds / 60;
const daySeconds = 86400;
const validTimeframe = barSeconds === 300 || barSeconds === 900;
const validSession = !sessionInput || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(sessionInput);
const offset = sessionInput && validSession
  ? Number(sessionInput.slice(0, 2)) * 3600 + Number(sessionInput.slice(3)) * 60 : 0;
const flatAfter = validTimeframe ? Math.floor(Math.min(1425, Math.max(120, flatSetting)) / barMinutes) * barMinutes : 0;
const enabled = validTimeframe && validSession;
const sessionOf = (stamp) => Math.floor((stamp - offset) / daySeconds);
const volumeLookback = 10;

if (!validTimeframe) log('Open a 5m or 15m chart with trade-volume data.');
else if (!validSession) log('Enter a session start as HH:MM in chart time, or leave it blank for auto.');

const upper = new Float64Array(n).fill(NaN);
const lower = new Float64Array(n).fill(NaN);
const vwap = new Float64Array(n).fill(NaN);
const minutes = new Float64Array(n).fill(NaN);
const supplyTop = new Float64Array(n).fill(NaN);
const supplyBottom = new Float64Array(n).fill(NaN);
const demandTop = new Float64Array(n).fill(NaN);
const demandBottom = new Float64Array(n).fill(NaN);
const setups = new Map();

// A base followed by a strong close beyond its range forms a zone.
function displacementZone(base, impulse, session) {
  const body = Math.abs(impulse.close - impulse.open);
  if (body < Math.max(Math.abs(base.close - base.open) * 1.4, (base.high - base.low) * 0.6)) return null;
  if (base.close <= base.open && impulse.close > base.high && impulse.close > impulse.open) {
    return { direction: 1, low: base.low, high: base.open, session };
  }
  if (base.close >= base.open && impulse.close < base.low && impulse.close < impulse.open) {
    return { direction: -1, low: base.open, high: base.high, session };
  }
  return null;
}

function firstLevel(levels, direction, price) {
  const ahead = levels.filter((level) => Number.isFinite(level) && direction * (level - price) >= 0);
  return ahead.length ? (direction > 0 ? Math.min(...ahead) : Math.max(...ahead)) : NaN;
}

function directionalClose(i, direction) {
  const range = high[i] - low[i];
  return direction > 0 ? close[i] > open[i] && close[i] > low[i] + 0.6 * range
    : close[i] < open[i] && close[i] < high[i] - 0.6 * range;
}

function scan() {
  const volumeHistory = new Map();
  let day = null;
  let start = 0;
  let complete = false;
  let openingHigh = -Infinity;
  let openingLow = Infinity;
  let sessionHigh = -Infinity;
  let sessionLow = Infinity;
  let previousHigh = NaN;
  let previousLow = NaN;
  let sessionNumber = 0;
  let zones = [];
  let bucket = null;
  let base = null;
  let watch = null;
  const breakouts = new Set();
  const reactionBars = Math.max(2, Math.ceil(20 / barMinutes));
  let shares = 0;
  let priceVolume = 0;
  let ready = !requireVolume;

  for (let i = 0; i < n; i++) {
    const stamp = time[i];
    const session = sessionOf(stamp);
    if (session !== day) {
      previousHigh = complete ? sessionHigh : NaN;
      previousLow = complete ? sessionLow : NaN;
      day = session;
      sessionNumber++;
      start = sessionInput ? day * daySeconds + offset : stamp;
      complete = sessionInput ? stamp === start : i > 0 || stamp === day * daySeconds;
      openingHigh = sessionHigh = -Infinity;
      openingLow = sessionLow = Infinity;
      shares = priceVolume = 0;
      zones = zones.filter((zone) => sessionNumber - zone.session <= 5);
      bucket = base = watch = null;
      breakouts.clear();
    } else if (stamp - time[i - 1] !== barSeconds) {
      complete = false;
      zones = [];
    }

    const minute = (stamp - start) / 60;
    minutes[i] = minute;
    const barVolume = Math.max(0, volume[i] || 0);
    shares += barVolume;
    priceVolume += barVolume * (high[i] + low[i] + close[i]) / 3;
    if (shares > 0) vwap[i] = priceVolume / shares;
    if (!complete) continue;

    let volumeConfirmed = barVolume > 0;
    if (requireVolume) {
      const history = volumeHistory.get(minute) ?? [];
      const baseline = history.length === volumeLookback ? history.reduce((sum, value) => sum + value, 0) / volumeLookback : 0;
      ready ||= baseline > 0;
      volumeConfirmed &&= baseline > 0 && barVolume >= baseline;
      history.push(barVolume);
      if (history.length > volumeLookback) history.shift();
      volumeHistory.set(minute, history);
    }

    if (minute < openingMinutes) {
      openingHigh = Math.max(openingHigh, high[i]);
      openingLow = Math.min(openingLow, low[i]);
    } else {
      upper[i] = openingHigh;
      lower[i] = openingLow;
    }

    const intersects = (zone) => low[i] <= zone.high && high[i] >= zone.low;
    const supply = zones.filter((zone) => zone.direction < 0 && zone.low >= close[i]);
    const demand = zones.filter((zone) => zone.direction > 0 && zone.high <= close[i]);
    const closestSupply = supply.reduce((best, zone) => !best || zone.low < best.low ? zone : best, null);
    const closestDemand = demand.reduce((best, zone) => !best || zone.high > best.high ? zone : best, null);
    if (closestSupply) { supplyTop[i] = closestSupply.high; supplyBottom[i] = closestSupply.low; }
    if (closestDemand) { demandTop[i] = closestDemand.high; demandBottom[i] = closestDemand.low; }

    if (watch && !watch.zone) {
      const direction = watch.direction;
      const candidates = zones.filter((zone) => zone.direction === -direction && intersects(zone)
        && (direction > 0 ? zone.high > openingHigh && close[i - 1] <= zone.low
          : zone.low < openingLow && close[i - 1] >= zone.high));
      const onPath = (zone) => direction > 0 ? zone.low : zone.high;
      candidates.sort((a, b) => direction * (onPath(a) - onPath(b)));
      if (candidates.length) Object.assign(watch, { zone: candidates[0], since: i, extreme: direction > 0 ? high[i] : low[i] });
    }

    let entry = null;
    if (watch && !watch.zone) {
      const { direction } = watch;
      const edge = direction > 0 ? openingHigh : openingLow;
      const wick = direction > 0 ? low[i] : high[i];
      const firstRetest = !watch.openingRetested && direction * (close[i - 1] - edge) > 0
        && direction * (wick - edge) <= 0;
      if (firstRetest) {
        watch.openingRetested = true;
        if (tradeOpeningRetest && direction * (close[i] - edge) > 0 && volumeConfirmed && directionalClose(i, direction)) {
          entry = { direction, stop: wick, label: 'Opening-range retest' };
          watch = null;
        }
      }
      if (watch && direction * (close[i] - edge) <= 0) watch = null;
    }
    if (watch?.zone) {
      const { direction, zone } = watch;
      const near = direction > 0 ? zone.low : zone.high;
      const far = direction > 0 ? zone.high : zone.low;
      const wick = direction > 0 ? high[i] : low[i];
      if (i - watch.since >= reactionBars) {
        watch = null;
      } else if (watch.broken) {
        const retestWick = direction > 0 ? low[i] : high[i];
        if (direction * (close[i] - far) <= 0 || direction * (retestWick - near) < 0) watch = null;
        else if (direction * (retestWick - far) <= 0 && volumeConfirmed && directionalClose(i, direction)) {
          entry = { direction, stop: retestWick, zone, label: 'Zone break and retest' };
          watch = null;
        }
      } else {
        watch.extreme = direction > 0 ? Math.max(wick, watch.extreme) : Math.min(wick, watch.extreme);
        if (direction * (close[i] - far) > 0) {
          if (volumeConfirmed && directionalClose(i, direction)) Object.assign(watch, { broken: true, since: i });
          else watch = null;
        } else if (direction * (close[i] - near) < 0 && volumeConfirmed && directionalClose(i, -direction)) {
          entry = { direction: -direction, stop: watch.extreme, zone, label: 'First-touch zone rejection' };
          watch = null;
        }
      }
    }

    if (entry && minute + barMinutes <= flatAfter - holdMinutes && (entry.direction > 0 || allowShorts)) {
      const { direction } = entry;
      const long = direction > 0;
      const stopPrice = entry.stop - direction * close[i] * 0.0002;
      const levels = long ? [sessionHigh, previousHigh, openingHigh] : [sessionLow, previousLow, openingLow];
      for (const zone of zones) if (zone !== entry.zone && zone.direction === -direction) levels.push(long ? zone.low : zone.high);
      const targetBoundary = firstLevel(levels, direction, close[i]);
      const risk = direction * (close[i] - stopPrice);
      if (risk >= close[i] * 0.00035 && risk <= close[i] * 0.008 && Number.isFinite(targetBoundary)) {
        setups.set(i, { long, stopPrice, targetBoundary, label: entry.label });
      }
    }

    // A touched or gapped-through zone is no longer fresh, even outside the entry window.
    zones = zones.filter((zone) => zone.direction > 0 ? low[i] > zone.high : high[i] < zone.low);
    if (minute >= openingMinutes) {
      const crossed = close[i] > openingHigh && close[i - 1] <= openingHigh ? 1
        : close[i] < openingLow && close[i - 1] >= openingLow ? -1 : 0;
      if (crossed && !breakouts.has(crossed)) {
        breakouts.add(crossed);
        watch = { direction: crossed, zone: null };
      }
    }

    const slot = Math.floor(minute / zoneMinutes);
    if (bucket?.slot !== slot) bucket = { slot, open: open[i], high: high[i], low: low[i], count: 0 };
    bucket.count++;
    bucket.high = Math.max(bucket.high, high[i]);
    bucket.low = Math.min(bucket.low, low[i]);
    bucket.close = close[i];
    if ((minute + barMinutes) % zoneMinutes === 0 && bucket.count * barMinutes === zoneMinutes) {
      const zone = base?.slot === slot - 1 ? displacementZone(base, bucket, sessionNumber) : null;
      if (zone && zone.high > zone.low) zones.push(zone);
      base = bucket;
    }

    sessionHigh = Math.max(sessionHigh, high[i]);
    sessionLow = Math.min(sessionLow, low[i]);
  }

  if (!vwap.some(Number.isFinite)) log('No positive volume found. Load candles with trade volume.');
  else if (!ready) log('The optional relative-volume filter needs 10 prior sessions.');
  else if (!setups.size) log('No opening breakout was followed by a qualifying first-touch zone reaction.');
  else log('Entries are skipped when fees, slippage or the next open leave less than 3R before the nearest target level.');
}

if (enabled) scan();
plot(vwap, { title: 'Session VWAP', color: '#F2A33A' });
plot(upper, { title: 'Opening range high', color: '#8E8A82', style: 'step' });
plot(lower, { title: 'Opening range low', color: '#8E8A82', style: 'step' });
const st = plot(supplyTop, { title: 'Fresh supply top', color: '#E45F64', style: 'step', hideLegend: true });
const sb = plot(supplyBottom, { title: 'Fresh supply bottom', color: '#E45F64', style: 'step', hideLegend: true });
const dt = plot(demandTop, { title: 'Fresh demand top', color: '#4CAF80', style: 'step', hideLegend: true });
const db = plot(demandBottom, { title: 'Fresh demand bottom', color: '#4CAF80', style: 'step', hideLegend: true });
fill(st, sb, { color: 'rgba(228, 95, 100, 0.12)' });
fill(dt, db, { color: 'rgba(76, 175, 128, 0.12)' });

let entries = 0;
let pendingEquity = null;
let tradeEquity = null;
let stopped = false;
strategy.onBar((i, s) => {
  if (!enabled || i === 0) return;
  const position = s.position;
  if (sessionOf(time[i]) !== sessionOf(time[i - 1])) {
    entries = 0;
    pendingEquity = tradeEquity = null;
    stopped = Boolean(position.side);
    if (position.side) { s.close(null, { comment: 'Session rollover' }); return; }
  }
  if (pendingEquity != null) {
    if (position.side || s.equity !== pendingEquity) {
      entries++;
      tradeEquity = pendingEquity;
    }
    pendingEquity = null;
  }
  if (position.side) {
    if (minutes[i] + barMinutes >= flatAfter) s.close(null, { comment: 'Scheduled exit' });
    else if (time[i] - time[i - 1] !== barSeconds) s.close(null, { comment: 'Data gap exit' });
    else if ((position.barsInTrade + 1) * barMinutes >= holdMinutes) s.close(null, { comment: 'Time exit' });
    return;
  }
  if (tradeEquity != null) {
    if (s.equity < tradeEquity) stopped = true;
    tradeEquity = null;
  }
  if (stopped || entries >= 2) return;
  const setup = setups.get(i);
  if (!setup) return;

  pendingEquity = s.equity;
  const order = {
    validThrough: time[i] + barSeconds,
    bracket: {
      stopPrice: setup.stopPrice, targetBoundary: setup.targetBoundary, riskPercent,
      rewardR: 3, rewardAfterCosts: true, maxExposurePercent: 50,
    },
  };
  if (setup.long) s.long(setup.label, order);
  else s.short(setup.label, order);
});
