// Wickline strategy. Paste into the Script Editor on a 15-minute chart.
// Hourly zones use four consecutive 15-minute candles on UTC hour boundaries.
strategy('Supply and Demand First Retest', {
  fillOn: 'open',
  pyramiding: 1,
  commission: 0.05,
  slippage: 0.02,
});

const scale = input('Zone Difference Scale', 1.8, { min: 1, max: 100, step: 0.1 });
const minDeparture = input('Minimum departure (zone widths)', 0, { min: 0, max: 5, step: 0.25 });
const riskPercent = input('Equity risk (%)', 0.5, { min: 0.01, max: 5, step: 0.01 });
const stopBuffer = input('Stop buffer (%)', 0.05, { min: 0, max: 2, step: 0.01 });
const rewardR = input('Target (R)', 2, { min: 0.25, max: 10, step: 0.25 });
const allowShorts = input('Allow shorts', true);

const is15MinuteChart = timeframe.seconds === 900;
if (!is15MinuteChart) log('Switch the active chart to 15m to run this strategy. Other timeframes produce no trades.');

let hour = null;
let previousHour = null;
let zones = [];

function confirmHour() {
  const a = previousHour;
  const b = hour;
  previousHour = b.complete && b.count === 4 ? b : null;
  if (!a || !previousHour || b.start !== a.start + 3600) return;
  const priorBody = Math.abs(a.close - a.open);
  const body = Math.abs(b.close - b.open);
  if (body === 0 || body < priorBody * scale) return;

  // The two-candle formation and boundaries match the supply and demand indicator.
  if (b.close > b.open && a.close <= a.open && a.close <= b.close && a.open >= b.open) {
    const top = a.open;
    const bottom = Math.min(a.low, b.low);
    if (minDeparture > 0 && b.close - top < minDeparture * (top - bottom)) return;
    zones.push({ long: true, top, bottom, departed: b.close > top });
  } else if (allowShorts && b.close < b.open && a.close >= a.open && a.close >= b.close && a.open <= b.open) {
    const bottom = a.open;
    const top = Math.max(a.high, b.high);
    if (minDeparture > 0 && bottom - b.close < minDeparture * (top - bottom)) return;
    zones.push({ long: false, top, bottom, departed: b.close < bottom });
  }
}

strategy.onBar((i, s) => {
  if (!is15MinuteChart) return;
  const start = Math.floor(time[i] / 3600) * 3600;
  if (!hour || hour.start !== start) {
    if (hour) confirmHour();
    hour = { start, open: open[i], high: high[i], low: low[i], close: close[i], count: 0, complete: true };
  }
  hour.complete &&= time[i] === start + hour.count * 900;
  hour.count++;
  hour.high = Math.max(hour.high, high[i]);
  hour.low = Math.min(hour.low, low[i]);
  hour.close = close[i];

  let signal = null;
  zones = zones.filter((zone) => {
    const breached = zone.long ? low[i] < zone.bottom : high[i] > zone.top;
    if (breached) return false;
    const outside = zone.long ? close[i] > zone.top : close[i] < zone.bottom;
    if (!zone.departed) {
      zone.departed = outside;
      return true;
    }
    if (low[i] <= zone.top && high[i] >= zone.bottom) zone.touched = true;
    if (!zone.touched || !outside) return true;

    // Consume the first rejection even if another position blocks the trade.
    signal = zone;
    return false;
  });

  if (!signal || s.position.side) return;
  // When several zones reject on one candle, use the most recently confirmed one.
  const stopPrice = signal.long
    ? signal.bottom * (1 - stopBuffer / 100)
    : signal.top * (1 + stopBuffer / 100);
  const opts = { bracket: { stopPrice, riskPercent, rewardR } };
  if (signal.long) s.long('Demand retest', opts);
  else s.short('Supply retest', opts);
});
