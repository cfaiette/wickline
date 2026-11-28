// Paste into Wickline's Script Editor on a 1m chart with trade-volume data.
// Use regular-session candles for session markets. For overnight sessions,
// enter the session open as it appears on the chart.
strategy('VWAP Sweep Scalper', {
  fillOn: 'open',
  pyramiding: 1,
  commission: 0.01,
  slippage: 0.01,
});

const maxEntries = Math.min(2, Math.max(1, Math.floor(input('Max entries per session', 2, { min: 1, max: 2 }))));
const riskPercent = Math.min(0.2, Math.max(0.025, input('Equity risk per entry (%)', 0.10,
  { min: 0.025, max: 0.2, step: 0.025 })));
const allowShorts = input('Allow shorts', true);
const minRelativeVolume = input('Relative volume threshold', 1.1, { min: 0.5, max: 3, step: 0.1 });
const sessionInput = input('Session start (chart HH:MM)', '').trim();
const flatAfter = Math.max(45, Math.min(1425, Math.floor(input('Flatten after open (minutes)', 180,
  { min: 45, max: 1425, step: 5 }))));

const lookback = 20;
const swingLookback = 12;
const maxHold = 12;
const barSeconds = 60;
const daySeconds = 86400;
const validSession = !sessionInput || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(sessionInput);
const offset = sessionInput && validSession
  ? Number(sessionInput.slice(0, 2)) * 3600 + Number(sessionInput.slice(3)) * 60 : 0;
const enabled = timeframe.seconds === barSeconds && validSession;
const sessionOf = (stamp) => Math.floor((stamp - offset) / daySeconds);

if (timeframe.seconds !== barSeconds) log('Open a one-minute chart with trade-volume data.');
else if (!validSession) log('Enter the session start as HH:MM in chart time, or leave it blank for auto.');

const vwap = new Float64Array(n).fill(NaN);
const demand = new Float64Array(n).fill(NaN);
const supply = new Float64Array(n).fill(NaN);
const minutes = new Float64Array(n).fill(NaN);
const signals = new Map();

function scan() {
  let day = null;
  let start = 0;
  let contiguous = 0;
  let sessionVolume = 0;
  let priceVolume = 0;
  let validOpen = false;
  let hasBaseline = false;

  for (let i = 0; i < n; i++) {
    const stamp = time[i];
    const currentDay = sessionOf(stamp);
    if (currentDay !== day) {
      day = currentDay;
      start = sessionInput ? day * daySeconds + offset : stamp;
      validOpen = sessionInput ? stamp === start : i > 0 || stamp === day * daySeconds;
      contiguous = 0;
      sessionVolume = 0;
      priceVolume = 0;
    } else if (stamp - time[i - 1] !== barSeconds) {
      validOpen = false; // A gap invalidates session VWAP for the rest of that session.
    }
    contiguous++;
    const minute = (stamp - start) / barSeconds;
    minutes[i] = minute;
    if (volume[i] > 0) {
      sessionVolume += volume[i];
      priceVolume += volume[i] * (high[i] + low[i] + close[i]) / 3;
    }
    if (sessionVolume > 0) vwap[i] = priceVolume / sessionVolume;
    if (!validOpen || contiguous <= lookback || minute > flatAfter - maxHold - 1) continue;

    let lowZone = Infinity;
    let highZone = -Infinity;
    let sumRange = 0;
    let sumVolume = 0;
    for (let j = i - lookback; j < i; j++) {
      sumRange += high[j] - low[j];
      sumVolume += Math.max(0, volume[j] || 0);
      if (j >= i - swingLookback) {
        lowZone = Math.min(lowZone, low[j]);
        highZone = Math.max(highZone, high[j]);
      }
    }
    demand[i] = lowZone;
    supply[i] = highZone;
    const averageRange = sumRange / lookback;
    const candleRange = high[i] - low[i];
    hasBaseline ||= sumVolume > 0;
    if (!(averageRange > 0) || !(sumVolume > 0) || !(volume[i] > 0) || candleRange < averageRange) continue;
    const activeVolume = volume[i] >= minRelativeVolume * sumVolume / lookback;
    if (!activeVolume && candleRange < 1.5 * averageRange) continue;

    const long = low[i] < lowZone && close[i] > lowZone && close[i] < vwap[i - 1]
      && close[i] > open[i] && close[i] >= low[i] + 0.6 * candleRange;
    const short = allowShorts && high[i] > highZone && close[i] < highZone && close[i] > vwap[i - 1]
      && close[i] < open[i] && close[i] <= high[i] - 0.6 * candleRange;
    if (!long && !short) continue;

    const buffer = 0.15 * averageRange;
    const stopPrice = long ? low[i] - buffer : high[i] + buffer;
    const stopDistance = Math.abs(close[i] - stopPrice);
    if (stopDistance < 0.7 * averageRange || stopDistance > 0.0025 * close[i]) continue;
    if (Math.abs(vwap[i - 1] - close[i]) < 1.25 * stopDistance) continue;
    signals.set(i, { long, stopPrice });
  }

  if (!vwap.some(Number.isFinite)) log('No positive volume found. Load one-minute trade-volume data.');
  else if (!hasBaseline) log('Load complete sessions with at least 20 candles before the entry window closes.');
  else if (!signals.size) log('No one-minute zone sweep met the VWAP, volume, and range checks.');
}

if (enabled) scan();
plot(vwap, { title: 'Session VWAP', color: '#F2A33A' });
plot(demand, { title: 'Recent demand', color: '#4CAF80', style: 'step' });
plot(supply, { title: 'Recent supply', color: '#E45F64', style: 'step' });

let entries = 0;
let equityBeforeEntry = null;
let stopForSession = false;
strategy.onBar((i, s) => {
  if (!enabled || i === 0) return;
  const position = s.position;
  if (sessionOf(time[i]) !== sessionOf(time[i - 1])) {
    entries = 0;
    equityBeforeEntry = null;
    stopForSession = Boolean(position.side);
    if (position.side) { s.close(null, { comment: 'Session rollover' }); return; }
  }
  if (position.side) {
    if (minutes[i] >= flatAfter - 1) s.close(null, { comment: 'Scheduled exit' });
    else if (time[i] - time[i - 1] !== barSeconds) s.close(null, { comment: 'Data gap exit' });
    else if (position.barsInTrade >= maxHold - 1) s.close(null, { comment: 'Time exit' });
    return;
  }
  if (equityBeforeEntry != null) {
    if (s.equity < equityBeforeEntry) stopForSession = true;
    equityBeforeEntry = null;
  }
  if (stopForSession || entries >= maxEntries) return;

  const signal = signals.get(i);
  if (!signal) return;
  entries++;
  equityBeforeEntry = s.equity;
  const order = {
    validThrough: time[i] + barSeconds,
    bracket: { stopPrice: signal.stopPrice, riskPercent, rewardR: 1, rewardAfterCosts: true, maxExposurePercent: 50 },
  };
  if (signal.long) s.long('Demand sweep', order);
  else s.short('Supply sweep', order);
});
