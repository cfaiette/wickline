export const SCREENER_INTERVALS = Object.freeze({ '1m': 60, '5m': 300, '15m': 900, '1h': 3600 });
export const SCREENER_TIMEFRAMES = Object.keys(SCREENER_INTERVALS).join(', ');

export const DEFAULT_SCREENER = {
  id: 'builtin:opening-range',
  name: 'Opening Range & Breakout 3R',
  code: "screener('Opening Range & Breakout 3R', { timeframe: '5m' }, market => market.openingRange3R());",
};

export const SCREENER_TEMPLATE = {
  label: 'Relative Volume',
  code: `// Save, then select this strategy in Trade Finder.
screener('Relative Volume', { timeframe: '15m' }, (market) => {
  const recent = market.bars.slice(-13);
  if (recent.length < 13) return false;
  const last = recent.pop();
  const average = recent.reduce((sum, bar) => sum + bar.volume, 0) / recent.length;
  const relativeVolume = last.volume / average;
  if (!(average > 0 && relativeVolume >= 1.5)) return false;
  return { label: 'Volume at least 1.5× average', relativeVolume, score: Math.min(100, relativeVolume * 25) };
});`,
};

// Ignore comments and strings when identifying the declaration for the editor and script picker.
export function isScreenerScript(code) {
  const declaration = /(?:^|;)\s*screener\s*\(/m;
  return typeof code === 'string' && code.includes('screener') && declaration.test(code.replace(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, ' ',
  ));
}

export function screenerTimeframe(value) {
  if (typeof value !== 'string' || !Object.hasOwn(SCREENER_INTERVALS, value)) {
    throw new Error(`Screener timeframe must be one of ${SCREENER_TIMEFRAMES}`);
  }
  return value;
}

export function screenerMatch(value, costBps) {
  if (value === false || value == null) return null;
  if (value === true) return {};
  if (typeof value !== 'object' || Array.isArray(value) || typeof value.then === 'function') {
    throw new Error('A Screener Strategy must return true, false, or a setup object');
  }
  const { label, score, relativeVolume, side, entry, stop, target } = value;
  const result = {};
  if (typeof label === 'string') result.label = label.slice(0, 100);
  if (Number.isFinite(score)) result.score = Math.round(Math.max(0, Math.min(100, score)));
  if (Number.isFinite(relativeVolume) && relativeVolume >= 0) result.relativeVolume = relativeVolume;
  if (side == null && entry == null && stop == null && target == null) return result;
  const direction = side === 'long' ? 1 : side === 'short' ? -1 : 0;
  const risk = direction * (entry - stop);
  const reward = direction * (target - entry);
  if (![entry, stop, target].every((price) => Number.isFinite(price) && price > 0) || !(risk > 0 && reward > 0)) {
    throw new Error('A setup needs side, entry, stop and target in trade order');
  }
  const cost = entry * costBps / 10000;
  const ratio = (reward - cost) / (risk + cost);
  if (!Number.isFinite(ratio)) throw new Error('Setup reward or risk is outside the supported range');
  return { ...result, direction, entry, stop, target, ratio };
}
