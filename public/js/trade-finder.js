import { dataMode } from './env.js';
import { displayTicker, loadTradeSnapshot } from './datafeed.js';
import { MARKET_GROUPS } from './markets.js';
import { prepareTradeSnapshot } from './trade-scan.js';
import { engine, scriptStore } from './scripts.js';
import { DEFAULT_SCREENER, isScreenerScript, SCREENER_INTERVALS } from './screener-script.js';
import { OPENING_RANGE_RETEST } from './opening-range-retest.js';
import { esc, fixed, formatNumber, smartDecimals, store } from './util.js';
import { locale } from './i18n.js';

const GROUPS = [
  { label: 'ETFs', id: 'etfs', tickers: ['SPY', 'QQQ', 'IWM', 'TLT', 'GLD', 'USO'] },
  { label: 'Stocks', id: 'us', tickers: ['AAPL', 'NVDA', 'MSFT', 'TSLA'] },
  { label: 'Index & rate futures', id: 'futures', tickers: ['ES=F', 'NQ=F', 'RTY=F', 'ZN=F'] },
  { label: 'Commodity futures', id: 'commodities', tickers: ['GC=F', 'SI=F', 'CL=F', 'NG=F'] },
  { label: 'Crypto', id: 'coinbase', tickers: ['BTC-USD', 'ETH-USD', 'SOL-USD'] },
];
const UNIVERSE = GROUPS.flatMap(({ id, label, tickers }) => MARKET_GROUPS.find((g) => g.id === id).items
  .filter((item) => tickers.includes(displayTicker(item.full)))
  .map((item) => ({ ...item, group: id, label })));
const REFRESH_MS = 60000;
const dateKey = () => new Date().toDateString();
const timeLabel = (seconds) => new Date(seconds * 1000).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
const replayLabel = (seconds) => new Date(seconds * 1000).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
const formatPrice = (n, precision) => formatNumber(n, Number.isInteger(precision) && precision >= 0 && precision <= 8 ? precision : smartDecimals(n));
const STATUS = {
  checking: 'Checking data', paused: 'Paused for today', closed: 'Market closed', delayed: 'Delayed data', stale: 'Stale data',
  unavailable: 'Data unavailable', warming: 'Waiting for completed candles', 'no-setup': 'Watching', error: 'Strategy error',
};
const REASON = {
  'no-volume': 'Volume unavailable', 'quiet-volume': 'Relative volume below 1.25×', 'weak-close': 'No strong directional close',
  'no-break': 'No confirmed breakout or retest', invalidated: 'Price moved through the setup',
  'stop-distance': 'Stop distance outside limits', 'no-target': 'No confirmed target level', 'low-reward': 'Below 3R after costs',
  filtered: 'Filtered by strategy',
  'replay-unconfirmed': 'Replay time unconfirmed', 'replay-no-history': 'No candles for this replay time',
  'replay-no-session': 'Replay session hours unavailable', 'replay-request': 'Replay data request failed',
};

export class TradeFinder {
  constructor(el, onPick, onNewStrategy) {
    this.el = el;
    this.onPick = onPick;
    const saved = store.get('tradeFinder', {});
    this.strategyId = saved?.strategyId ?? DEFAULT_SCREENER.id;
    this.group = GROUPS.some((g) => g.id === saved?.group) ? saved.group : 'all';
    this.cost = Number.isFinite(saved?.cost) ? Math.min(100, Math.max(0, saved.cost)) : 4;
    this.doneDate = saved?.doneDate ?? '';
    this.replayAt = null;
    this.results = new Map();
    this.el.innerHTML = `<div class="sc-filters tf-scan-controls">
      <label>Markets <select class="select" data-scan="group"><option value="all">All tracked markets</option>
        ${GROUPS.map(({ id, label }) => `<option value="${id}">${esc(label)}</option>`).join('')}</select></label>
      <label>Screener Strategy <select class="select" data-scan="strategy"></select></label>
      <button class="tb-btn" type="button" data-scan="new">New strategy</button>
      <label class="sc-price" title="Estimated spread, fees, and slippage for both sides of the trade">Round-trip cost <input type="number" min="0" max="100" step="0.5" data-scan="cost"> bps</label>
      <button class="tb-btn" type="button" data-scan="refresh">Scan now</button>
      <span class="spacer"></span>
      <button class="tb-btn" type="button" data-scan="done">Done for today</button>
    </div>
    <div class="tf-scan-status muted" role="status"></div>
    <div class="sc-table-wrap tf-scan-results"></div>
    <div class="tf-scan-note muted">The strategy sets the candle interval, filters markets, and can score matches. Entry and risk levels are estimates.</div>`;
    for (const key of ['group', 'cost']) this.el.querySelector(`[data-scan="${key}"]`).value = this[key];
    this.strategySelect = el.querySelector('[data-scan="strategy"]');
    this.renderStrategies();
    scriptStore.onChange((id) => {
      const previous = this.strategyId;
      this.renderStrategies();
      if (id === null || id === previous || this.strategyId !== previous) this.scan();
    });
    this.status = el.querySelector('.tf-scan-status');
    this.body = el.querySelector('.tf-scan-results');
    this.refreshButton = el.querySelector('[data-scan="refresh"]');
    this.doneButton = el.querySelector('[data-scan="done"]');
    el.addEventListener('click', (e) => {
      const button = e.target.closest('button');
      const full = button?.dataset.openSymbol;
      if (full && this.results.has(full)) this.onPick(full, this.tf);
      if (button?.dataset.scan === 'new') onNewStrategy?.();
      if (button === this.refreshButton) this.scan();
      if (button === this.doneButton) {
        this.doneDate = this.isDone ? '' : dateKey();
        this.save();
        this.scan();
      }
    });
    el.addEventListener('change', (e) => {
      const { scan } = e.target.dataset;
      if (scan === 'strategy') this.strategyId = e.target.value;
      else if (scan === 'group') this.group = e.target.value;
      else if (scan === 'cost') {
        const value = e.target.valueAsNumber;
        if (Number.isFinite(value)) this.cost = Math.max(0, Math.min(value, 100));
        e.target.value = this.cost;
      } else return;
      this.save();
      this.scan();
    });
  }

  renderStrategies() {
    this.strategies = [DEFAULT_SCREENER, OPENING_RANGE_RETEST, ...scriptStore.list().filter((s) => !s.community && isScreenerScript(s.code))
      .sort((a, b) => a.name.localeCompare(b.name))];
    if (!this.strategies.some((s) => s.id === this.strategyId)) {
      this.strategyId = DEFAULT_SCREENER.id;
      this.save();
    }
    this.strategySelect.innerHTML = this.strategies.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
    this.strategySelect.value = this.strategyId;
  }

  get isDone() { return this.doneDate === dateKey(); }
  save() { store.set('tradeFinder', { group: this.group, strategyId: this.strategyId, cost: this.cost, doneDate: this.doneDate }); }

  open() { this.active = true; this.scan(); }

  close() {
    this.active = false;
    this.controller?.abort();
    this.pending = null;
    clearTimeout(this.timer);
  }

  setReplayTime(at) {
    const previous = this.replayAt;
    if (at === previous) return;
    this.replayAt = at;
    const forward = previous != null && at > previous;
    // During playback, let the current historical batch finish before scanning the latest step.
    if (forward && this.pending) return;
    this.scan(forward);
  }

  async scan(keepResults = false) {
    if (!this.active) return;
    this.controller?.abort();
    clearTimeout(this.timer);
    const controller = new AbortController();
    this.controller = controller;
    const at = this.replayAt;
    const replayAt = at == null ? null : Math.min(at, Math.floor(Date.now() / 1000));
    this.pending = controller;
    try {
      await this.runScan(controller.signal, replayAt, keepResults);
    } finally {
      if (this.pending === controller) {
        this.pending = null;
        if (at !== this.replayAt) this.scan(true);
      }
    }
  }

  async runScan(signal, replayAt, keepResults) {
    const replay = replayAt != null;
    const prefix = replay ? `Replay · ${replayLabel(replayAt)} · ` : '';
    const strategy = this.strategies.find((s) => s.id === this.strategyId);
    if (this.describedCode !== strategy.code) this.tf = undefined;
    const universe = UNIVERSE.filter((item) => this.group === 'all' || item.group === this.group);
    const paused = !replay && this.isDone;
    const results = new Map(universe.map((item) => [item.full, { ...item, status: paused ? 'paused' : 'checking' }]));
    if (!keepResults || this.lastReplayResult == null) {
      this.lastReplayResult = null;
      this.results = results;
      this.renderResults();
    }
    const previous = this.lastReplayResult == null ? '' : ` · Showing results from ${replayLabel(this.lastReplayResult)}`;
    this.doneButton.hidden = replay;
    this.doneButton.textContent = this.isDone ? 'Resume scanning' : 'Done for today';
    this.refreshButton.disabled = true;
    if (paused) {
      this.status.textContent = 'Scanning paused for today.';
      this.timer = setTimeout(() => this.scan(), REFRESH_MS);
      return;
    }

    this.status.textContent = `${prefix}Loading ${strategy.name}…${previous}`;
    let tf;
    try {
      const result = await engine().run(strategy.code, [], {}, { screenerMode: 'describe' });
      if (signal.aborted) return;
      tf = this.tf = result.screener.timeframe;
      this.describedCode = strategy.code;
    } catch (error) {
      if (signal.aborted) return;
      for (const row of results.values()) row.status = 'error';
      this.results = results;
      this.lastReplayResult = null;
      this.renderResults();
      this.status.textContent = `${prefix}${strategy.name} · ${error.message}`;
      this.refreshButton.disabled = false;
      return;
    }
    this.status.textContent = `${prefix}${tf} candles · Checking ${universe.length} markets…${previous}`;
    const server = await dataMode() === 'server';
    if (signal.aborted) return;
    let next = 0;
    const totals = new Map();
    const step = SCREENER_INTERVALS[tf];
    const costBps = this.cost;
    // Keep chart traffic responsive while the screener is collecting candle snapshots.
    const worker = async () => {
      while (!signal.aborted && next < universe.length) {
        const item = universe[next++];
        let snapshot;
        let detail;
        if (server || item.group === 'coinbase') {
          try {
            snapshot = await loadTradeSnapshot(item.full, tf, AbortSignal.any([signal, AbortSignal.timeout(10000)]), replayAt);
          } catch (error) {
            if (replay && !signal.aborted) detail = error.name === 'TimeoutError' ? 'The data request timed out' : String(error.message).slice(0, 200);
          }
        }
        if (signal.aborted) return;
        const now = replayAt ?? Math.floor(Date.now() / 1000);
        const prepared = snapshot ? prepareTradeSnapshot(snapshot, { now, step, costBps, replay })
          : { status: 'unavailable', ...(detail ? { reason: 'replay-request', detail } : {}) };
        let result = prepared;
        if (!prepared.status) {
          const market = { ...prepared.market, symbol: item.full, group: item.group };
          try {
            const response = await engine().run(strategy.code, prepared.bars, {}, { screenerMode: 'scan', market });
            result = { observation: prepared.observation, ...response.screener.scan };
          } catch (error) {
            result = { status: 'error', detail: error.message, observation: prepared.observation };
          }
        }
        if (signal.aborted) return;
        totals.set(result.status, (totals.get(result.status) ?? 0) + 1);
        if (result.reason === 'replay-unconfirmed') totals.set(result.reason, (totals.get(result.reason) ?? 0) + 1);
        results.set(item.full, { ...item, ...result });
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, universe.length) }, worker));
    if (signal.aborted) return;

    this.results = results;
    this.lastReplayResult = replayAt;
    this.renderResults();
    const checked = ['match', 'no-setup', 'warming'].reduce((sum, key) => sum + (totals.get(key) ?? 0), 0);
    const skipped = (totals.get('stale') ?? 0) + (totals.get('delayed') ?? 0);
    const matches = totals.get('match') ?? 0;
    const errors = totals.get('error') ?? 0;
    const qualifiers = matches ? `${matches} matched`
      : checked ? 'No markets matched' : errors ? 'Strategy evaluation failed' : replay ? 'No replay data to evaluate' : 'No fresh markets to evaluate';
    const context = !server ? ' · Stock and futures data require the Wickline server' : '';
    const clock = replay ? prefix : `${timeLabel(Math.floor(Date.now() / 1000))} · `;
    const available = replay ? 'with replay data' : 'with fresh data';
    const skippedLabel = replay ? 'missing recent candles' : 'stale or delayed';
    const unconfirmed = totals.get('replay-unconfirmed') ?? 0;
    const replayNotice = unconfirmed ? ` · Server did not confirm the replay time for ${unconfirmed} markets` : '';
    this.status.textContent = `${clock}${tf} candles · ${qualifiers} · ${checked + errors} ${available} · ${totals.get('closed') ?? 0} closed · ${skipped} ${skippedLabel} · ${totals.get('unavailable') ?? 0} unavailable${errors ? ` · ${errors} strategy errors` : ''}${context}${replayNotice}`;
    this.refreshButton.disabled = false;
    if (!replay) this.timer = setTimeout(() => this.scan(), REFRESH_MS);
  }

  renderResults() {
    const rank = (row) => row.setup ? 0 : row.status === 'no-setup' ? 1 : row.status === 'warming' ? 2 : 3;
    const ranked = [...this.results.values()].sort((a, b) => rank(a) - rank(b)
      || (b.setup?.score ?? 0) - (a.setup?.score ?? 0) || (b.setup?.ratio ?? 0) - (a.setup?.ratio ?? 0));
    const scroll = this.body.scrollTop;
    const focused = this.body.contains(document.activeElement) ? document.activeElement.dataset.openSymbol : null;
    const rows = ranked.map((row, index) => {
      const { setup, observation } = row;
      const side = setup?.direction === 1 ? 'Long' : setup?.direction === -1 ? 'Short' : '';
      const label = setup?.label || ({ 'opening-retest': 'Opening retest', 'range-break': 'Range break' })[setup?.kind];
      const state = setup ? [side, label].filter(Boolean).join(' · ') || 'Matched'
        : REASON[row.reason] ?? STATUS[row.status];
      const price = setup?.entry ?? observation?.price;
      const volume = setup?.relativeVolume ?? observation?.relativeVolume;
      const ratio = setup?.ratio ?? observation?.ratio;
      const signalAt = setup?.signalAt ?? observation?.signalAt;
      return `<tr${setup && index === 0 ? ' class="current"' : ''} data-scan-status="${row.status}">
        <td class="sc-sym"><b>${esc(displayTicker(row.full))}</b><span>${esc(row.name)} · ${esc(row.label)}</span></td>
        <td class="${side === 'Long' ? 'up' : side === 'Short' ? 'down' : setup ? 'hot' : 'muted'}"${row.detail ? ` title="${esc(row.detail)}"` : ''}>${esc(state)}</td>
        <td>${Number.isFinite(price) ? formatPrice(price, setup?.precision ?? observation?.precision) : '—'}</td>
        <td>${Number.isFinite(setup?.stop) ? formatPrice(setup.stop, setup.precision ?? observation?.precision) : '—'}</td><td>${Number.isFinite(setup?.target) ? formatPrice(setup.target, setup.precision ?? observation?.precision) : '—'}</td>
        <td>${Number.isFinite(ratio) ? `${fixed(ratio, 2)}R` : '—'}</td><td>${Number.isFinite(volume) ? `${fixed(volume, 2)}×` : '—'}</td>
        <td class="${setup ? 'hot' : 'muted'}">${setup?.score ?? '—'}</td><td>${signalAt ? timeLabel(signalAt) : '—'}</td>
        <td><button type="button" class="tb-btn" data-open-symbol="${esc(row.full)}">Open chart</button></td></tr>`;
    });
    this.body.innerHTML = `<table class="sc-table tf-scan-table"><thead><tr>
      <th>Market</th><th>Status / setup</th><th title="Estimated entry for qualified setups, otherwise the latest closed candle">Price / entry</th><th>Stop</th><th>Target</th><th>Net R</th>
      <th title="Relative volume reported by the strategy">Rel. vol.</th><th>Score</th><th>Candle closed</th><th></th>
      </tr></thead><tbody>${rows.join('')}</tbody></table>`;
    this.body.scrollTop = scroll;
    if (focused) this.body.querySelector(`[data-open-symbol="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }
}
