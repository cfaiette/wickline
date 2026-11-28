// Wickline strategy for 5m or 15m candles with volume. Use regular-session candles
// on session markets. For overnight markets, enter the open as shown on your chart.
// 5m uses VWAP pullbacks. 15m uses failed breakouts of the first 30-minute range.
strategy('Intraday Zone Strategy', { fillOn: 'open', pyramiding: 1, commission: 0.01, slippage: 0.01 });

const riskPercent = Math.max(0.025, Math.min(0.2, input('Equity risk per entry (%)', 0.10,
  { min: 0.025, max: 0.2, step: 0.025 })));
const allowShorts = input('Allow shorts', true);
const sessionInput = input('Session start (chart HH:MM)', '').trim();
const requestedFlat = input('Flatten after open (minutes)', 180, { min: 120, max: 1425, step: 15 });

const barSeconds = timeframe.seconds;
const barMinutes = barSeconds / 60;
const isPullback = barSeconds === 300;
const holdMinutes = isPullback ? 30 : 60;
const openingMinutes = isPullback ? 15 : 30;
const flatAfter = Math.floor(Math.max(120, Math.min(1425, requestedFlat)) / barMinutes) * barMinutes;
const daySeconds = 86400;
const validTimeframe = isPullback || barSeconds === 900;
const validSession = !sessionInput || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(sessionInput);
const offset = sessionInput && validSession
  ? Number(sessionInput.slice(0, 2)) * 3600 + Number(sessionInput.slice(3)) * 60 : 0;
const enabled = validTimeframe && validSession;
const sessionOf = (stamp) => Math.floor((stamp - offset) / daySeconds);
const volumeSessions = 10;

if (!validTimeframe) log('Open a 5m or 15m chart with trade-volume data.');
else if (!validSession) log('Enter a session start as HH:MM in chart time, or leave it blank for auto.');

const upper = new Float64Array(n).fill(NaN);
const lower = new Float64Array(n).fill(NaN);
const vwap = new Float64Array(n).fill(NaN);
const minutes = new Float64Array(n).fill(NaN);
const signals = new Map();

function scan() {
  const pastVolume = new Map();
  let day = null;
  let start = 0;
  let complete = false;
  let sessionOpen = 0;
  let priceVolume = 0;
  let shares = 0;
  let openingHigh = -Infinity;
  let openingLow = Infinity;
  let ready = false;

  for (let i = 0; i < n; i++) {
    const stamp = time[i];
    const session = sessionOf(stamp);
    if (session !== day) {
      day = session;
      start = sessionInput ? day * daySeconds + offset : stamp;
      complete = sessionInput ? stamp === start : i > 0 || stamp === day * daySeconds;
      sessionOpen = open[i];
      priceVolume = 0;
      shares = 0;
      openingHigh = -Infinity;
      openingLow = Infinity;
    } else if (stamp - time[i - 1] !== barSeconds) {
      complete = false;
    }

    const minute = (stamp - start) / 60;
    minutes[i] = minute;
    const barVolume = Math.max(0, volume[i] || 0);
    shares += barVolume;
    priceVolume += barVolume * (high[i] + low[i] + close[i]) / 3;
    if (shares > 0) vwap[i] = priceVolume / shares;
    if (!complete) continue;

    if (minute < openingMinutes) {
      openingHigh = Math.max(openingHigh, high[i]);
      openingLow = Math.min(openingLow, low[i]);
    } else if (!isPullback) {
      upper[i] = openingHigh;
      lower[i] = openingLow;
    }

    let volumeConfirmed = barVolume > 0;
    if (isPullback) {
      const history = pastVolume.get(minute) ?? [];
      const hasHistory = history.length === volumeSessions;
      const average = history.reduce((sum, value) => sum + value, 0) / volumeSessions;
      volumeConfirmed &&= hasHistory && average > 0 && barVolume >= average;
      ready ||= hasHistory && average > 0;
      history.push(barVolume);
      if (history.length > volumeSessions) history.shift();
      pastVolume.set(minute, history);
    } else {
      ready ||= shares > 0 && minute >= openingMinutes;
    }

    if (minute < openingMinutes || minute + barMinutes > flatAfter - holdMinutes || !volumeConfirmed) continue;
    const width = high[i] - low[i];
    const strongUpClose = close[i] > low[i] + 0.65 * width;
    const strongDownClose = close[i] < high[i] - 0.65 * width;
    let long, short;
    if (isPullback) {
      const priorVwap = vwap[i - 1];
      long = low[i] <= priorVwap && close[i] > priorVwap && close[i] > sessionOpen && strongUpClose;
      short = high[i] >= priorVwap && close[i] < priorVwap && close[i] < sessionOpen && strongDownClose;
    } else {
      long = low[i] < openingLow && close[i] > openingLow && close[i] < vwap[i] && strongUpClose;
      short = high[i] > openingHigh && close[i] < openingHigh && close[i] > vwap[i] && strongDownClose;
    }

    const direction = long ? 1 : allowShorts && short ? -1 : 0;
    if (!direction) continue;
    const stopPrice = (long ? low[i] : high[i]) - direction * close[i] * 0.0002;
    const distance = direction * (close[i] - stopPrice);
    if (distance >= close[i] * 0.00035 && distance <= close[i] * 0.008) signals.set(i, { long, stopPrice });
  }

  if (!vwap.some(Number.isFinite)) log('No positive volume found. Load candles with trade volume.');
  else if (!ready && isPullback) log('The 5m setup needs 10 prior sessions to calculate relative volume.');
  else if (!signals.size) log('No setup met the entry conditions in the loaded sessions.');
}

if (enabled) scan();
plot(vwap, { title: 'Session VWAP', color: '#F2A33A' });
if (enabled && !isPullback) {
  plot(upper, { title: 'Opening range high', color: '#E45F64', style: 'step' });
  plot(lower, { title: 'Opening range low', color: '#4CAF80', style: 'step' });
}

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
    if (minutes[i] + barMinutes >= flatAfter) s.close(null, { comment: 'Scheduled exit' });
    else if (time[i] - time[i - 1] !== barSeconds) s.close(null, { comment: 'Data gap exit' });
    else if ((position.barsInTrade + 1) * barMinutes >= holdMinutes) s.close(null, { comment: 'Time exit' });
    return;
  }
  if (equityBeforeEntry != null) {
    if (s.equity < equityBeforeEntry) stopForSession = true;
    equityBeforeEntry = null;
  }
  if (stopForSession || entries >= 2) return;
  const signal = signals.get(i);
  if (!signal) return;

  entries++;
  equityBeforeEntry = s.equity;
  const order = {
    validThrough: time[i] + barSeconds,
    bracket: { stopPrice: signal.stopPrice, riskPercent, rewardR: 1, rewardAfterCosts: true, maxExposurePercent: 50 },
  };
  if (signal.long) s.long(isPullback ? 'VWAP reclaim' : 'Demand rejection', order);
  else s.short(isPullback ? 'VWAP rejection' : 'Supply rejection', order);
});
