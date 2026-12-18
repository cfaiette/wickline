export const DAILY_RSI_MEAN_REVERSION = {
  id: 'builtin:daily-rsi-mean-reversion',
  label: 'Daily RSI Mean Reversion (Close)',
  code: `strategy('Daily RSI Mean Reversion (Close)', {
  fillOn: 'close', size: { percent: 99 }, pyramiding: 1, commission: 0.05, slippage: 0.02,
});

const length = input('RSI length', 14, { min: 2, max: 250, step: 1 });
const entry = input('Enter below RSI', 30, { min: 1, max: 98, step: 1 });
const exit = input('Exit above RSI', 50, { min: 2, max: 99, step: 1 });
const lastClosed = input('Latest candle is closed', false);

if (timeframe.seconds !== 86400) {
  log('Switch to a 1D chart to run this strategy.');
  return;
}
if (!Number.isInteger(length) || length < 2 || length > 250 || !(0 < entry && entry < exit && exit < 100)) {
  log('Use an RSI length from 2 to 250 and thresholds with 0 < entry < exit < 100.');
  return;
}

const changes = close.map((price, i) => i ? price - close[i - 1] : NaN);
const gains = ta.rma(changes.map((change) => Math.max(change, 0)), length);
const losses = ta.rma(changes.map((change) => Math.max(-change, 0)), length);
const rsi = ta.rsi(close, length);

const boundary = (i, target) => {
  if (!Number.isFinite(gains[i]) || !Number.isFinite(losses[i])) return NaN;
  const ratio = target / (100 - target);
  const imbalance = (length - 1) * (ratio * losses[i] - gains[i]);
  return close[i] + (imbalance >= 0 ? imbalance : imbalance / ratio);
};

plot(close.map((_, i) => boundary(i - 1, entry)), { title: 'Entry ceiling (prior close)', color: '#34B886', style: 'step' });
plot(close.map((_, i) => boundary(i - 1, exit)), { title: 'Exit floor (prior close)', color: '#EC5246', style: 'step' });

const lastConfirmed = close.length - (lastClosed ? 1 : 2);
const nextEntry = boundary(lastConfirmed, entry);
const nextExit = boundary(lastConfirmed, exit);
if (lastClosed) {
  plot(close.map((_, i) => i === lastConfirmed ? nextEntry : NaN), { title: 'Next session entry ceiling', color: '#34B886' });
  plot(close.map((_, i) => i === lastConfirmed ? nextExit : NaN), { title: 'Next session exit floor', color: '#EC5246' });
}
if (Number.isFinite(nextEntry) && Number.isFinite(nextExit)) {
  log('Next session after latest confirmed close: enter below ' + nextEntry.toFixed(4)
    + '; exit above ' + nextExit.toFixed(4) + '.');
}

strategy.onBar((i, s) => {
  if (i > lastConfirmed || !Number.isFinite(gains[i - 1]) || !Number.isFinite(losses[i - 1])) return;
  if (s.position.side === 'long' && rsi[i] > exit) {
    s.close('RSI long', { comment: 'Daily RSI above exit threshold' });
  } else if (!s.position.side && rsi[i] < entry) {
    s.long('RSI long', { comment: 'Daily RSI below entry threshold' });
  }
});
`,
};
