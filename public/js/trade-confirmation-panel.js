import { confirmTrade, suggestTradeLevels, SUGGESTED_STOP_ATR, SUGGESTED_TARGET_R } from './trade-confirmation.js';

export function openTradeConfirmation(chart) {
  if (chart.el.querySelector('.trade-confirmation')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'trade-confirmation';
  dialog.setAttribute('aria-label', 'Trade confirmation');
  dialog.innerHTML = `
    <form>
      <header><strong>Trade confirmation</strong><button type="button" class="tb-btn" aria-label="Close">×</button></header>
      <p class="trade-context"></p>
      <div class="trade-inputs">
        <label>Side<select name="direction"><option value="1">Buy / Long</option><option value="-1">Sell / Short</option></select></label>
        <label>Entry<input name="entry" type="number" step="any" min="0" required></label>
        <label>Stop<input name="stop" type="number" step="any" min="0" required></label>
        <label>Target<input name="target" type="number" step="any" min="0" required></label>
        <label>Max hold (bars)<input name="horizon" type="number" value="10" min="1" max="100" required></label>
        <label>Round-trip costs (bps)<input name="costBps" type="number" value="10" min="0" step="any" required></label>
      </div>
      <button type="submit" class="tb-btn on">Check setup</button>
      <button type="button" class="tb-btn" data-suggest-levels>Suggest levels</button>
      <output class="trade-result" aria-live="polite"></output>
      <p class="trade-levels-note" aria-live="polite"></p>
      <p>Compares historical entries at candle close by rolling VWAP, ATR and time of day. R is the amount risked at the stop.</p>
    </form>`;
  const form = dialog.querySelector('form');
  const context = dialog.querySelector('.trade-context');
  const result = dialog.querySelector('output');
  const levelsNote = dialog.querySelector('.trade-levels-note');
  const manual = new Set();
  const setContext = (bar) => {
    context.textContent = bar
      ? chart.ticker + ' · ' + chart.state.tf + (chart.replay ? ' · Replay' : '')
      : 'No completed candle available';
  };
  const completedBars = () => {
    // Replay already truncates chart.bars. In live mode the final candle may be forming.
    return chart.replay ? chart.bars : chart.bars.slice(0, -1);
  };
  const bar = completedBars().at(-1);
  setContext(bar);
  if (bar) form.elements.entry.value = bar.close;
  const refreshLevels = () => {
    const entry = form.elements.entry.valueAsNumber;
    const direction = Number(form.elements.direction.value);
    const levels = suggestTradeLevels(completedBars(), { entry, direction, precision: chart.meta.precision });
    for (const name of ['stop', 'target']) {
      if (!manual.has(name)) form.elements[name].value = levels?.[name] ?? '';
    }
    levelsNote.textContent = levels
      ? `Suggested stop uses ${SUGGESTED_STOP_ATR}× the recent average true range. The target is ${SUGGESTED_TARGET_R}× the suggested risk. Edit either level.`
      : 'Enter a valid price and load enough completed candles with price movement for suggested levels.';
  };
  refreshLevels();
  form.addEventListener('input', ({ target }) => {
    result.textContent = '';
    if (target.name === 'stop' || target.name === 'target') manual.add(target.name);
    else if (target.name === 'entry' || target.name === 'direction') refreshLevels();
  });
  form.querySelector('[data-suggest-levels]').addEventListener('click', () => {
    manual.clear();
    result.textContent = '';
    refreshLevels();
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const bars = completedBars();
    setContext(bars.at(-1));
    const fields = new FormData(form);
    const setup = Object.fromEntries([...fields].map(([name, value]) => [name, Number(value)]));
    const score = confirmTrade(bars, { ...setup, tfSec: chart.tf.sec });
    result.dataset.verdict = score.verdict;
    if (score.verdict === 'Check trade inputs') {
      result.textContent = 'Place the stop and target on opposite sides of the entry for the selected direction.';
    } else if (score.verdict === 'Insufficient data') {
      result.textContent = 'Insufficient data · ' + score.count + ' comparable trades found. Requires 30.';
    } else {
      const r = (value) => (value >= 0 ? '+' : '') + value.toFixed(2) + 'R';
      result.textContent = score.verdict + ' · ' + Math.round(score.winRate * 100) + '% net wins · ' +
        r(score.averageR) + ' average · ' + r(score.recentR) + ' recent · ' + score.count + ' trades';
    }
  });
  dialog.querySelector('header button').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  chart.el.append(dialog);
  dialog.showModal();
}
