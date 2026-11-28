// Wickline one-minute strategy inspired by Zarattini, Aziz and Barbon's Noise Area.
// Research: https://ssrn.com/abstract=4824172
// Use regular-session candles. Set a chart-time open for overnight sessions.
strategy('Noise Band Momentum', {
  fillOn: 'open',
  pyramiding: 1,
  commission: 0.01,
  slippage: 0.01,
});

const riskPercent = Math.max(0.025, Math.min(0.2, input('Equity risk per entry (%)', 0.10,
  { min: 0.025, max: 0.2, step: 0.025 })));
const allowShorts = input('Allow shorts', true);
const sessionInput = input('Session start (chart HH:MM)', '').trim();
const flatAfter = Math.max(90, Math.min(1425, Math.floor(input('Flatten after open (minutes)', 180,
  { min: 90, max: 1425, step: 5 }))));

// Wickline's standard Yahoo 1m history is seven calendar days. Choose 14 for the paper's baseline
// when enough minute history is available.
const lookback = Math.max(2, Math.min(30, Math.floor(input('Prior sessions for noise bands', 3,
  { min: 2, max: 30, step: 1 }))));
const interval = 30;
const maxHold = 12;
const daySeconds = 86400;
const barSeconds = 60;
const validSession = !sessionInput || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(sessionInput);
const offset = sessionInput && validSession
  ? Number(sessionInput.slice(0, 2)) * 3600 + Number(sessionInput.slice(3)) * 60 : 0;
const enabled = timeframe.seconds === barSeconds && validSession;
const sessionOf = (stamp) => Math.floor((stamp - offset) / daySeconds);

if (timeframe.seconds !== barSeconds) log('Open a one-minute chart with regular-session trade volume.');
else if (!validSession) log('Enter the session start as HH:MM in chart time, or leave it blank for auto.');

const upper = new Float64Array(n).fill(NaN);
const lower = new Float64Array(n).fill(NaN);
const vwap = new Float64Array(n).fill(NaN);
const minutes = new Float64Array(n).fill(NaN);
const signals = new Map();

function scan() {
  const past = new Map();
  let session = null;
  let start = 0;
  let sessionOpen = 0;
  let previousClose = 0;
  let complete = false;
  let priceVolume = 0;
  let shares = 0;
  let ready = false;

  for (let i = 0; i < n; i++) {
    const stamp = time[i];
    const day = sessionOf(stamp);
    if (day !== session) {
      previousClose = complete ? close[i - 1] : NaN;
      session = day;
      start = sessionInput ? day * daySeconds + offset : stamp;
      complete = sessionInput ? stamp === start : i > 0 || stamp === day * daySeconds;
      sessionOpen = open[i];
      priceVolume = 0;
      shares = 0;
    } else if (stamp - time[i - 1] !== barSeconds) {
      complete = false;
    }
    const minute = (stamp - start) / barSeconds;
    minutes[i] = minute;
    if (volume[i] > 0) {
      shares += volume[i];
      priceVolume += volume[i] * (high[i] + low[i] + close[i]) / 3;
    }
    if (shares > 0) vwap[i] = priceVolume / shares;
    if (!complete || !(sessionOpen > 0)) continue;

    const moves = past.get(minute) ?? [];
    if (moves.length === lookback && previousClose > 0) {
      const expected = moves.reduce((sum, move) => sum + move, 0) / lookback;
      upper[i] = Math.max(sessionOpen, previousClose) * (1 + expected);
      lower[i] = Math.min(sessionOpen, previousClose) * (1 - expected);
      ready = true;
      if ((minute + 1) % interval === 0 && minute + 1 <= flatAfter - maxHold && volume[i] > 0) {
        const long = close[i] > Math.max(upper[i], vwap[i]);
        const short = allowShorts && close[i] < Math.min(lower[i], vwap[i]);
        if (long || short) {
          const line = long ? Math.max(upper[i], vwap[i]) : Math.min(lower[i], vwap[i]);
          const stopPrice = line * (long ? 0.9998 : 1.0002);
          signals.set(i, { long, stopPrice });
        }
      }
    }
    // The current session contributes to the baseline only after its signal has been evaluated.
    moves.push(Math.abs(close[i] / sessionOpen - 1));
    if (moves.length > lookback) moves.shift();
    past.set(minute, moves);
  }
  if (!vwap.some(Number.isFinite)) log('No positive volume found. Load one-minute trade-volume data.');
  else if (!ready) log('Load at least ' + lookback + ' prior sessions of one-minute data to build the noise bands.');
  else if (!signals.size) log('No scheduled check found a confirmed noise-band breakout.');
}

if (enabled) scan();
plot(upper, { title: 'Upper noise band', color: '#4FA3F7' });
plot(lower, { title: 'Lower noise band', color: '#E45F64' });
plot(vwap, { title: 'Session VWAP', color: '#F2A33A' });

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
    else {
      const line = position.side === 'long' ? Math.max(upper[i], vwap[i]) : Math.min(lower[i], vwap[i]);
      if (position.side === 'long' ? close[i] < line : close[i] > line) s.close(null, { comment: 'Momentum fade' });
    }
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
  if (signal.long) s.long('Upper-band breakout', order);
  else s.short('Lower-band breakout', order);
});
