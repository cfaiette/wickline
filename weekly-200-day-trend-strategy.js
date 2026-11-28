// Paste into Wickline's Script Editor on a daily chart.
// Evaluate on the first trading candle of each week, then fill at the next open.
strategy('Weekly 200-Day Trend', {
  fillOn: 'open',
  size: { percent: 99 },
  pyramiding: 1,
  commission: 0.05,
  slippage: 0.02,
});

const length = input('Moving average (days)', 200, { min: 20, max: 400, step: 1 });
const startDate = input('First signal date (YYYY-MM-DD, blank for all)', '');
const isDaily = timeframe.seconds === 86400;
const startTime = startDate ? Date.parse(startDate + 'T00:00:00Z') / 1000 : -Infinity;
if (!isDaily) log('Switch to a daily chart to run this strategy.');
if (Number.isNaN(startTime)) log('Use YYYY-MM-DD for the first signal date.');

const average = ta.sma(close, length);
plot(average, { title: 'Trend average', color: '#F2A33A' });

// Shift the Unix calendar so each bucket starts on Monday.
const week = (t) => Math.floor((t + 3 * 86400) / 604800);
strategy.onBar((i, s) => {
  if (!isDaily || !(time[i] >= startTime) || i < 1 || !Number.isFinite(average[i])) return;
  if (week(time[i]) === week(time[i - 1])) return;

  if (s.position.side && close[i] < average[i]) s.close(null, { comment: 'Below trend' });
  else if (!s.position.side && close[i] > average[i]) s.long('Above trend');
});
