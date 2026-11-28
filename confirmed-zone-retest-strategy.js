// Paste into Wickline's Script Editor on a 15m chart with trade-volume data.
// Use regular-session candles for session markets. For overnight sessions, set the
// session start to the opening time shown on the chart.
// This uses the two-candle zone pattern from Supply and Demand Zones MTF.
strategy('Confirmed Zone Retest', {
  fillOn: 'open',
  pyramiding: 1,
  commission: 0.05,
  slippage: 0.02,
});

const tradeLimit = Math.max(1, Math.min(2, Math.floor(input('Max entries per session', 2, { min: 1, max: 2 }))));
const riskPercent = Math.max(0.05, Math.min(0.5, input('Equity risk per entry (%)', 0.25, { min: 0.05, max: 0.5, step: 0.05 })));
const volumeMultiple = input('Relative volume threshold', 1.2, { min: 0.5, max: 3, step: 0.1 });
const allowShorts = input('Allow shorts', true);
const zoneFrame = input('Zone timeframe', '15m', { options: ['15m', '30m', '1h'] });
const sessionInput = input('Session start (chart HH:MM, blank = auto)', '').trim();
const flattenMinute = Math.max(60, Math.min(1410, Math.floor(input('Flatten after open (minutes)', 180,
  { min: 60, max: 1410, step: 15 }) / 15) * 15));
const openingZones = input('Setup mode', 'Opening zones', { options: ['Opening zones', 'Confirmed retests'] }) === 'Opening zones';
const zoneSeconds = zoneFrame === '1h' ? 3600 : zoneFrame === '30m' ? 1800 : 900;
const barSeconds = 900;
const daySeconds = 86400;
const relativeVolumeSessions = 10;
const validSessionInput = !sessionInput || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(sessionInput);
const offset = sessionInput && validSessionInput
  ? Number(sessionInput.slice(0, 2)) * 3600 + Number(sessionInput.slice(3)) * 60 : 0;
const supported = timeframe.seconds === barSeconds && validSessionInput;
if (timeframe.seconds !== barSeconds) log('Open a 15-minute chart with trade-volume data.');
else if (!validSessionInput) log('Enter the session start as HH:MM in chart time, or leave it blank for auto.');

const sessionOf = (stamp) => Math.floor((stamp - offset) / daySeconds);
const elapsedMinutes = new Float64Array(n).fill(NaN);
const vwap = new Float64Array(n).fill(NaN);
const demand = new Float64Array(n).fill(NaN);
const supply = new Float64Array(n).fill(NaN);
const signals = new Map();

function scan() {
  let day = null;
  let session = 0;
  let sessionStart = NaN;
  let complete = false;
  let totalVolume = 0;
  let priceVolume = 0;
  let bucket = null;
  let prior = null;
  let openingHigh = NaN;
  let openingLow = NaN;
  let zones = [];
  const volumeHistory = new Map();
  const recentRanges = [];
  let hasVolumeBaseline = false;

  for (let i = 0; i < n; i++) {
    const stamp = time[i];
    const newSession = sessionOf(stamp) !== day;
    if (newSession) {
      day = sessionOf(stamp);
      session++;
      // In auto mode the day's first candle supplies the open, including when chart time shifts.
      sessionStart = sessionInput ? day * daySeconds + offset : stamp;
      // History can begin partway through the first session. An explicit open can verify it.
      complete = sessionInput ? stamp === sessionStart : i > 0 || stamp === day * daySeconds;
      totalVolume = 0;
      priceVolume = 0;
      bucket = null;
      prior = null;
      openingHigh = NaN;
      openingLow = NaN;
      zones = zones.filter((z) => session - z.session <= 5);
    } else if (stamp - time[i - 1] !== barSeconds) {
      complete = false;
    }

    const minute = (stamp - sessionStart) / 60;
    elapsedMinutes[i] = minute;
    const typicalPrice = (high[i] + low[i] + close[i]) / 3;
    const shares = Math.max(0, volume[i] || 0);
    if (shares > 0) {
      totalVolume += shares;
      priceVolume += shares * typicalPrice;
      vwap[i] = priceVolume / totalVolume;
    }
    const history = volumeHistory.get(minute) || [];
    const normalVolume = history.reduce((sum, value) => sum + value, 0) / history.length;
    const hasBaseline = history.length >= relativeVolumeSessions;
    hasVolumeBaseline ||= complete && hasBaseline;
    const activeVolume = hasBaseline && shares >= normalVolume * volumeMultiple;
    if (complete && shares > 0) {
      history.push(shares);
      if (history.length > relativeVolumeSessions) history.shift();
      volumeHistory.set(minute, history);
    }

    if (openingZones) {
      if (complete && minute < 30) {
        openingHigh = minute === 0 ? high[i] : Math.max(openingHigh, high[i]);
        openingLow = minute === 0 ? low[i] : Math.min(openingLow, low[i]);
      }
      if (minute >= 30 && openingHigh > openingLow) {
        const zoneWidth = (openingHigh - openingLow) / 4;
        demand[i] = openingLow + zoneWidth;
        supply[i] = openingHigh - zoneWidth;
        const averageRange = recentRanges.reduce((sum, range) => sum + range, 0) / recentRanges.length;
        const impulse = Math.abs(close[i] - open[i]) >= 0.55 * averageRange;
        // Breakouts require VWAP alignment. Rejections must reclaim the inside of the zone.
        const canEnter = complete && hasBaseline && shares > 0 && minute <= flattenMinute - 45 && (activeVolume || impulse);
        if (canEnter) {
          const longBreakout = close[i - 1] <= openingHigh && close[i] > openingHigh && close[i] > vwap[i];
          const shortBreakout = close[i - 1] >= openingLow && close[i] < openingLow && close[i] < vwap[i];
          const longRetest = low[i] <= demand[i] && close[i] > demand[i] && close[i] > typicalPrice;
          const shortRetest = high[i] >= supply[i] && close[i] < supply[i] && close[i] < typicalPrice;
          if (close[i] > open[i] && (longBreakout || longRetest)) {
            const stop = longBreakout ? Math.min(low[i], supply[i]) : Math.min(low[i], openingLow);
            signals.set(i, { long: true, stop, label: longBreakout ? 'Supply breakout' : 'Demand rejection' });
          } else if (allowShorts && close[i] < open[i] && (shortBreakout || shortRetest)) {
            const stop = shortBreakout ? Math.max(high[i], demand[i]) : Math.max(high[i], openingHigh);
            signals.set(i, { long: false, stop, label: shortBreakout ? 'Demand breakdown' : 'Supply rejection' });
          }
        }
      }
      if (complete) {
        recentRanges.push(high[i] - low[i]);
        if (recentRanges.length > 10) recentRanges.shift();
      }
      continue;
    }

    let signal = null;
    zones = zones.filter((zone) => {
      if (zone.long ? low[i] < zone.low : high[i] > zone.high) return false;
      if (low[i] <= zone.high && high[i] >= zone.low && zone.retestVolume == null) {
        zone.retestVolume = 0;
        zone.retestPriceVolume = 0;
      }
      if (zone.retestVolume == null) return true;
      zone.retestVolume += shares;
      zone.retestPriceVolume += shares * typicalPrice;
      const rejected = zone.long ? close[i] > zone.high : close[i] < zone.low;
      if (!rejected) return true;

      // A zone is consumed by its first rejection, even if the confirmations fail.
      const retestVwap = zone.retestPriceVolume / zone.retestVolume;
      const directionalClose = zone.long ? close[i] > open[i] && close[i] > retestVwap
        : close[i] < open[i] && close[i] < retestVwap;
      if (complete && activeVolume && directionalClose) signal = zone;
      return false;
    });
    // The last scheduled entry fill is 30 minutes before the scheduled flatten.
    if (signal && minute >= 15 && minute <= flattenMinute - 45) signals.set(i, signal);

    // Only full, consecutive higher-timeframe candles form zones. Finalize at the last 15m close.
    const barPhase = sessionStart % barSeconds;
    const start = Math.floor((stamp - barPhase) / zoneSeconds) * zoneSeconds + barPhase;
    if (bucket?.start !== start) bucket = { start, count: 0, open: open[i], high: high[i], low: low[i] };
    bucket.count++;
    bucket.high = Math.max(bucket.high, high[i]);
    bucket.low = Math.min(bucket.low, low[i]);
    bucket.close = close[i];
    if (stamp + barSeconds === start + zoneSeconds) {
      if (complete && bucket.count === zoneSeconds / barSeconds) {
        const body = Math.abs(bucket.close - bucket.open);
        const averageRange = recentRanges.reduce((sum, range) => sum + range, 0) / recentRanges.length;
        const impulse = recentRanges.length === 10 && body > 0 && body >= 0.75 * averageRange;
        if (prior?.start === start - zoneSeconds && impulse && body >= 1.8 * Math.abs(prior.close - prior.open)) {
          if (prior.close <= prior.open && bucket.close > prior.open && bucket.open <= prior.open && bucket.close > bucket.open) {
            zones.push({ long: true, high: prior.open, low: Math.min(prior.low, bucket.low), session });
          } else if (allowShorts && prior.close >= prior.open && bucket.close < prior.open && bucket.open >= prior.open && bucket.close < bucket.open) {
            zones.push({ long: false, low: prior.open, high: Math.max(prior.high, bucket.high), session });
          }
        }
        recentRanges.push(bucket.high - bucket.low);
        if (recentRanges.length > 10) recentRanges.shift();
        prior = bucket;
      } else {
        prior = null;
      }
    }

    demand[i] = zones.findLast((zone) => zone.long)?.high ?? NaN;
    supply[i] = zones.findLast((zone) => !zone.long)?.low ?? NaN;
  }
  if (!vwap.some(Number.isFinite)) log('No positive volume found. Load a symbol with 15-minute trade-volume data.');
  else if (!hasVolumeBaseline) log('Relative volume needs 10 prior sessions at the same time after the open. Check the session start and load more history.');
  else if (!signals.size) log('No zone setup met the price-action and confirmation checks during the entry window.');
}

if (supported) scan();
plot(vwap, { title: 'Session VWAP', color: '#F2A33A' });
plot(demand, { title: openingZones ? 'Opening demand edge' : 'Latest demand edge', color: '#4CAF80', style: 'step' });
plot(supply, { title: openingZones ? 'Opening supply edge' : 'Latest supply edge', color: '#E45F64', style: 'step' });

let entries = 0;
strategy.onBar((i, s) => {
  if (!supported || i === 0) return;
  const position = s.position;
  const inPosition = Boolean(position.side);
  if (sessionOf(time[i]) !== sessionOf(time[i - 1])) {
    entries = 0;
    if (inPosition) {
      entries = tradeLimit;
      s.close(null, { comment: 'Session rollover' });
      return;
    }
  }
  const minute = elapsedMinutes[i];
  if (inPosition && minute >= flattenMinute - 15) { s.close(null, { comment: 'Scheduled exit' }); return; }
  if (inPosition && openingZones && position.barsInTrade >= 2) { s.close(null, { comment: 'Time exit' }); return; }
  if (inPosition || entries >= tradeLimit) return;
  const signal = signals.get(i);
  if (!signal) return;

  const level = signal.stop ?? (signal.long ? signal.low : signal.high);
  const stopPrice = level * (signal.long ? 0.9995 : 1.0005);
  const opts = {
    validThrough: time[i] + barSeconds,
    bracket: { stopPrice, riskPercent, rewardR: openingZones ? 1.5 : 2, maxExposurePercent: 100 },
  };
  entries++;
  if (signal.long) s.long(signal.label ?? 'Confirmed demand retest', opts);
  else s.short(signal.label ?? 'Confirmed supply retest', opts);
});
