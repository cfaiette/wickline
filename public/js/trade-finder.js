import { apiUrl, dataMode } from './env.js';
import { displayTicker, loadScreenerUsStocks, loadTradeSnapshot } from './datafeed.js';
import { MARKET_GROUPS } from './markets.js';
import { OPENING_RANGE_MIN_CANDLES, prepareTradeSnapshot } from './trade-scan.js';
import { engine, scriptStore } from './scripts.js';
import { DEFAULT_SCREENER, PRICE_ONLY_SCREENER, isScreenerScript, SCREENER_INTERVALS } from './screener-script.js';
import { OPENING_RANGE_RETEST } from './opening-range-retest.js';
import { BREAK_RETEST_SCREENER } from './break-retest.js';
import { esc, fixed, formatNumber, smartDecimals, store } from './util.js';
import { locale } from './i18n.js';
import { formatReplayTime } from './timeframes.js';

const GROUPS = [
  { label: 'ETFs', id: 'etfs', tickers: ['SPY', 'QQQ', 'IWM', 'TLT', 'GLD', 'USO'] },
  { label: 'Stocks', id: 'us' },
  { label: 'Index & rate futures', id: 'futures', tickers: ['ES=F', 'NQ=F', 'RTY=F', 'ZN=F'] },
  { label: 'Commodity futures', id: 'commodities', tickers: ['GC=F', 'SI=F', 'CL=F', 'NG=F'] },
  { label: 'Crypto', id: 'coinbase', tickers: ['BTC-USD', 'ETH-USD', 'SOL-USD'] },
];
const FIXED_MARKETS = GROUPS.filter(({ tickers }) => tickers).flatMap(({ id, label, tickers }) => MARKET_GROUPS.find((g) => g.id === id).items
  .filter((item) => tickers.includes(displayTicker(item.full)))
  .map((item) => ({ ...item, group: id, label })));
const REFRESH_MS = 60000;
const REPLAY_STEP_SETTLE_MS = 60;
const REPLAY_PREVIEW_ROWS = 300;
const CACHE_TTL_MS = 10 * 60000;
const REPLAY_RESULT_LIMIT = 4;
function replayScanCutoff(at, tf) {
  if (at == null) return null;
  // Hourly equity bars close on the half hour; other tracked markets can close on the hour.
  const cadence = tf === '1h' ? 1800 : SCREENER_INTERVALS[tf];
  return cadence ? Math.floor(at / cadence) * cadence : at;
}
const dateKey = () => new Date().toDateString();
const timeLabel = (seconds) => new Date(seconds * 1000).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
const formatPrice = (n, precision) => formatNumber(n, Number.isInteger(precision) && precision >= 0 && precision <= 8 ? precision : smartDecimals(n));
const STATUS = {
  checking: 'Checking data', closed: 'Market closed', delayed: 'Delayed data', stale: 'Stale data',
  unavailable: 'Data unavailable', warming: 'Waiting for completed candles', 'no-setup': 'Watching', error: 'Strategy error',
};
const REASON = {
  'no-volume': 'Volume unavailable', 'quiet-volume': 'Relative volume below 1.25×', 'weak-close': 'No strong directional close',
  'no-break': 'No confirmed breakout or retest', invalidated: 'Price moved through the setup',
  'stop-distance': 'Stop distance outside limits', 'no-target': 'No confirmed target level', 'low-reward': 'Below 3R after costs',
  'first-candle': 'Waiting for the first candle to close', 'candle-gap': 'Missing recent session candles',
  filtered: 'Filtered by strategy',
  'replay-unconfirmed': 'Replay time unconfirmed', 'replay-no-history': 'No candles for this replay time',
  'replay-no-session': 'Replay session hours unavailable', 'replay-request': 'Replay data request failed',
};

const gatesPassed = (row) => (row.gates?.length ?? 0) - (row.gates?.at(-1)?.passed === false ? 1 : 0);
const resultRank = (row) => row.setup ? 0 : row.status === 'no-setup' ? 1 : row.status === 'warming' ? 2 : 3;

export function compareTradeRows(a, b, gates) {
  const rank = resultRank(a) - resultRank(b);
  if (rank) return rank;
  const passed = gatesPassed(a);
  const progress = gatesPassed(b) - passed;
  if (progress) return progress;
  const gate = gates[passed];
  if (gate && gate.format !== 'check') {
    const av = a.gates?.[passed]?.value;
    const bv = b.gates?.[passed]?.value;
    if (Number.isFinite(av) !== Number.isFinite(bv)) return Number.isFinite(av) ? -1 : 1;
    if (Number.isFinite(av) && av !== bv) return gate.order === 'asc' ? av - bv : bv - av;
  }
  return (b.setup?.score ?? 0) - (a.setup?.score ?? 0) || (b.setup?.ratio ?? 0) - (a.setup?.ratio ?? 0);
}

export function prioritizeTradeMarkets(markets, previous, gates, activeSymbol) {
  markets.sort((a, b) => {
    const ar = previous?.get(a.full);
    const br = previous?.get(b.full);
    const matches = Number(br?.status === 'match') - Number(ar?.status === 'match');
    if (matches) return matches;
    const depth = (br ? gatesPassed(br) : -1) - (ar ? gatesPassed(ar) : -1);
    if (depth) return depth;
    if (ar && br) {
      const rank = compareTradeRows(ar, br, gates);
      if (rank) return rank;
    }
    return Number(b.full === activeSymbol) - Number(a.full === activeSymbol);
  });
}

function gateText(gate, outcome) {
  if (!outcome) return '—';
  if (gate.format === 'check') return outcome.passed ? '✓' : '×';
  const { value } = outcome;
  if (!Number.isFinite(value)) return '—';
  if (gate.format === 'percent') return `${fixed(value * 100, 1)}%`;
  const suffix = gate.format === 'multiple' ? '×' : gate.format === 'r' ? 'R' : '';
  return `${fixed(value, 2)}${suffix}`;
}

function resultIcon(row, gateCount) {
  if (row.status !== 'match' && row.status !== 'no-setup') return '';
  const passed = gatesPassed(row);
  let icon, color, label;
  if (row.status === 'match') {
    icon = '✓';
    color = 'up';
    label = gateCount ? 'All gates passed' : 'Strategy matched';
  } else if (passed) {
    icon = '⚠︎';
    color = 'tf-result-partial';
    label = `${passed} of ${gateCount} gates passed · Strategy did not match`;
  } else {
    icon = '×';
    color = 'down';
    label = gateCount ? 'No gates passed' : 'Strategy did not match';
  }
  return `<span class="${color}" role="img" aria-label="${label}" title="${label}">${icon}</span>`;
}

export class TradeFinder {
  constructor(el, onPick, onNewStrategy, getScreenedStocks) {
    this.el = el;
    this.onPick = onPick;
    this.getScreenedStocks = getScreenedStocks;
    const saved = store.get('tradeFinder', {});
    this.strategyId = saved?.strategyId ?? DEFAULT_SCREENER.id;
    this.group = saved?.group === 'screened' || GROUPS.some((g) => g.id === saved?.group) ? saved.group : 'all';
    this.cost = Number.isFinite(saved?.cost) ? Math.min(100, Math.max(0, saved.cost)) : 4;
    this.doneDate = saved?.doneDate ?? '';
    this.scanEnabled = saved?.scanEnabled !== false;
    this.replayAt = null;
    this.results = new Map();
    this.gates = [];
    this.replayEvaluations = new Map();
    this.el.innerHTML = `<div class="sc-filters tf-scan-controls">
      <label>Markets <select class="select" data-scan="group"><option value="all">All tracked markets</option>
        <option value="screened">Screened</option>
        ${GROUPS.map(({ id, label }) => `<option value="${id}">${esc(label)}</option>`).join('')}</select></label>
      <label>Screener Strategy <select class="select" data-scan="strategy"></select></label>
      <button class="tb-btn" type="button" data-scan="new">New strategy</button>
      <label class="sc-price" title="Estimated spread, fees, and slippage for both sides of the trade">Round-trip cost <input type="number" min="0" max="100" step="0.5" data-scan="cost"> bps</label>
      <button class="tb-btn tf-scan-toggle" type="button" data-scan="toggle" role="switch" aria-label="Scan">
        <span class="tf-scan-switch" aria-hidden="true"></span><span data-scan-label></span>
      </button>
      <span class="spacer"></span>
      <button class="tb-btn" type="button" data-scan="done">Done for today</button>
    </div>
    <div class="tf-scan-status muted">
      <div class="tf-scan-status-line"><span class="spinner tf-scan-spinner" aria-hidden="true" hidden></span><span data-scan-status-text role="status"></span></div>
      <progress class="tf-scan-progress" aria-label="Market scan progress" hidden></progress>
    </div>
    <div class="sc-table-wrap tf-scan-results"></div>
    <div class="tf-scan-note muted">Rows that pass more strategy gates rank first. Within each group, the next gate sets the order.</div>`;
    for (const key of ['group', 'cost']) this.el.querySelector(`[data-scan="${key}"]`).value = this[key];
    this.strategySelect = el.querySelector('[data-scan="strategy"]');
    this.renderStrategies();
    scriptStore.onChange((id) => {
      const previous = this.strategyId;
      this.renderStrategies();
      if (id === null || id === previous || this.strategyId !== previous) this.scan();
    });
    this.status = el.querySelector('[data-scan-status-text]');
    this.spinner = el.querySelector('.tf-scan-spinner');
    this.progress = el.querySelector('.tf-scan-progress');
    this.body = el.querySelector('.tf-scan-results');
    this.scanButton = el.querySelector('[data-scan="toggle"]');
    this.scanLabel = this.scanButton.querySelector('[data-scan-label]');
    this.doneButton = el.querySelector('[data-scan="done"]');
    this.syncScanControls();
    el.addEventListener('click', (e) => {
      const button = e.target.closest('button');
      const full = button?.dataset.openSymbol;
      if (full && this.results.has(full)) this.onPick(full, this.tf);
      if (button?.dataset.scan === 'new') onNewStrategy?.();
      if (button === this.scanButton) this.toggleScan();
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
    this.strategies = [DEFAULT_SCREENER, PRICE_ONLY_SCREENER, OPENING_RANGE_RETEST, BREAK_RETEST_SCREENER, ...scriptStore.list().filter((s) => !s.community && isScreenerScript(s.code))
      .sort((a, b) => a.name.localeCompare(b.name))];
    if (!this.strategies.some((s) => s.id === this.strategyId)) {
      this.strategyId = DEFAULT_SCREENER.id;
      this.save();
    }
    this.strategySelect.innerHTML = this.strategies.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
    this.strategySelect.value = this.strategyId;
  }

  get isDone() { return this.doneDate === dateKey(); }

  getOptionSetups(now = Date.now() / 1000) {
    if (this.resultsReplayOffset != null) return [];
    const ageLimit = (SCREENER_INTERVALS[this.tf] ?? 0) + 45;
    return [...this.results.values()].filter(({ setup }) => setup?.signalAt <= now && now - setup.signalAt <= ageLimit
      && [1, -1].includes(setup.direction) && Number.isFinite(setup.target) && Number.isFinite(setup.stop))
      .sort((a, b) => compareTradeRows(a, b, this.gates));
  }
  get scanningEnabled() { return this.scanEnabled && (this.replayAt != null || !this.isDone); }
  save() { store.set('tradeFinder', { group: this.group, strategyId: this.strategyId, cost: this.cost, doneDate: this.doneDate, scanEnabled: this.scanEnabled }); }

  syncScanControls() {
    const enabled = this.scanningEnabled;
    this.scanButton.setAttribute('aria-checked', String(enabled));
    this.scanLabel.textContent = enabled ? 'Scan On' : 'Scan Off';
    this.doneButton.hidden = this.replayAt != null;
    this.doneButton.disabled = !this.scanEnabled;
    this.doneButton.textContent = this.isDone ? 'Resume scanning' : 'Done for today';
  }

  toggleScan() {
    this.scanEnabled = !this.scanningEnabled;
    if (this.scanEnabled && this.replayAt == null) this.doneDate = '';
    if (!this.scanEnabled) this.cancelStockList();
    this.save();
    this.scan();
  }

  cancelStockList() {
    if (!this.stockListController) return;
    this.stockListController.abort();
    this.stockListController = null;
    this.stockList = null;
  }

  loadStocks() {
    if (this.stockList && (this.stockListController || this.stockListExpires > Date.now())) return this.stockList;
    const controller = new AbortController();
    this.stockListController = controller;
    this.stockList = loadScreenerUsStocks(AbortSignal.any([controller.signal, AbortSignal.timeout(35000)])).then((stocks) => {
      if (this.stockListController === controller) {
        this.stockListController = null;
        this.stockListExpires = Date.now() + CACHE_TTL_MS;
      }
      return stocks;
    }, (error) => {
      if (this.stockListController === controller) {
        this.stockListController = null;
        this.stockList = null;
      }
      throw error;
    });
    return this.stockList;
  }

  showScanProgress(processed, total = null) {
    this.progress.hidden = processed == null || total === 0;
    this.spinner.hidden = this.progress.hidden || processed === total;
    if (this.progress.hidden) return;
    if (total == null) this.progress.removeAttribute('value');
    else {
      this.progress.max = total;
      this.progress.value = processed;
    }
  }

  open() { this.active = true; this.scan(); }

  close() {
    this.active = false;
    this.stopScan();
    this.cancelStockList();
  }

  stopScan() {
    this.controller?.abort();
    clearTimeout(this.timer);
    this.showScanProgress(null);
  }

  setReplayTime(at, offset = 0, symbol = null) {
    const cutoff = replayScanCutoff(at, this.tf);
    const unchanged = cutoff === replayScanCutoff(this.replayAt, this.tf);
    const offsetChanged = offset !== this.replayOffset;
    const wasReplay = this.replayAt != null;
    this.replayAt = at;
    this.replayOffset = offset;
    this.replaySymbol = symbol;
    if (!this.active) return;
    if (unchanged) {
      if (at != null && offsetChanged && this.resultsReplayOffset != null) {
        const label = formatReplayTime(cutoff, offset);
        this.status.textContent = this.status.textContent.replace(`Replay · ${this.resultsReplayLabel}`, `Replay · ${label}`);
        this.resultsReplayOffset = offset;
        this.resultsReplayLabel = label;
        this.renderResults();
      }
      return;
    }
    if (!this.scanningEnabled) {
      if (wasReplay !== (at != null)) this.scan();
      return;
    }
    this.stopScan();
    if (at == null) { this.scan(); return; }
    if (this.results.size) {
      this.results = new Map();
      this.renderResults();
    }
    this.syncScanControls();
    this.status.textContent = `Replay · ${formatReplayTime(cutoff, offset)} · Preparing scan…`;
    this.showScanProgress(0);
    this.timer = setTimeout(() => this.scan(), REPLAY_STEP_SETTLE_MS);
  }

  async scan() {
    if (!this.active) return;
    this.stopScan();
    this.syncScanControls();
    if (!this.scanningEnabled) {
      const rows = [...this.results.values()].filter(({ status }) => status !== 'checking');
      this.renderResults(rows);
      const previous = rows.length ? ` · Showing results from ${this.resultsReplayLabel || 'the last scan'}` : '';
      this.status.textContent = `${this.scanEnabled ? 'Scanning paused for today' : 'Scan Off'}${previous}`;
      if (this.scanEnabled) this.timer = setTimeout(() => this.scan(), REFRESH_MS);
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    this.showScanProgress(0);
    await this.runScan(controller.signal, this.replayAt);
  }

  async runScan(signal, replayAt) {
    const replay = replayAt != null;
    const prefix = () => replay ? `Replay · ${formatReplayTime(replayScanCutoff(replayAt, this.tf), this.replayOffset)} · ` : '';
    const strategy = this.strategies.find((s) => s.id === this.strategyId);
    if (this.describedCode !== strategy.code) {
      this.tf = undefined;
      this.gates = [];
      this.useRelativeVolume = undefined;
    }
    const universe = FIXED_MARKETS.filter((item) => this.group === 'all' || item.group === this.group);
    const includeStocks = this.group === 'all' || this.group === 'us';
    const screened = this.group === 'screened';
    const results = replay ? new Map() : new Map(universe.map((item) => [item.full, { ...item, status: 'checking' }]));
    this.results = results;
    this.resultsReplayOffset = replay ? this.replayOffset : null;
    this.resultsReplayLabel = replay ? formatReplayTime(replayScanCutoff(replayAt, this.tf), this.replayOffset) : '';
    this.renderResults();

    if (replay && replayAt > Math.floor(Date.now() / 1000)) {
      this.status.textContent = `${prefix()}Waiting for the replay candle to close`;
      this.showScanProgress(null);
      this.timer = setTimeout(() => this.scan(), REFRESH_MS);
      return;
    }
    if (!this.tf) {
      this.status.textContent = `${prefix()}Loading ${strategy.name}…`;
      try {
        const result = await engine().run(strategy.code, [], {}, { screenerMode: 'describe' });
        if (signal.aborted) return;
        this.tf = result.screener.timeframe;
        this.gates = result.screener.gates;
        this.useRelativeVolume = result.screener.useRelativeVolume;
        this.describedCode = strategy.code;
        this.renderResults();
      } catch (error) {
        if (signal.aborted) return;
        for (const row of results.values()) row.status = 'error';
        this.renderResults();
        this.status.textContent = `${prefix()}${strategy.name} · ${error.message}`;
        this.showScanProgress(null);
        return;
      }
    }
    const tf = this.tf;
    replayAt = replayScanCutoff(replayAt, tf);
    if (replay) this.resultsReplayLabel = formatReplayTime(replayAt, this.replayOffset);
    const costBps = this.cost;
    const cacheKey = JSON.stringify([apiUrl(''), strategy.code, costBps]);
    if (this.evaluationCacheKey !== cacheKey) {
      this.evaluationCacheKey = cacheKey;
      this.replayEvaluations.clear();
      this.liveCandidates = null;
    }
    const gateKeys = this.gates.map(({ key }) => key);
    const server = await dataMode() === 'server';
    if (signal.aborted) return;
    let stockNotice = screened && replay ? ' · Universe from current Stocks results' : '';
    if (screened) {
      this.status.textContent = `${prefix()}Loading screened stocks…`;
      try {
        if (!server) throw new Error('Screened markets require the Wickline server');
        const { rows } = await this.getScreenedStocks(signal);
        if (signal.aborted) return;
        for (const row of rows) universe.push({ ...row, group: 'us', label: 'Screened' });
      } catch (error) {
        if (signal.aborted) return;
        this.status.textContent = `${prefix()}Stocks results unavailable · ${error.message}`;
        this.showScanProgress(null);
        return;
      }
      if (!universe.length) {
        this.status.textContent = `${prefix()}No stocks match the current Stocks filters${stockNotice}`;
        this.showScanProgress(null);
        return;
      }
    }
    if (includeStocks && server) {
      this.status.textContent = `${prefix()}Loading the U.S. stock list…`;
      try {
        const stocks = await this.loadStocks();
        if (signal.aborted) return;
        for (const stock of stocks) {
          const item = { ...stock, group: 'us', label: 'Stocks' };
          universe.push(item);
          if (!replay) results.set(item.full, { ...item, status: 'checking' });
        }
      } catch (error) {
        if (signal.aborted) return;
        stockNotice = ` · U.S. stock list unavailable (${error.message})`;
      }
    }
    let previous = this.liveCandidates?.expires > Date.now() ? this.liveCandidates.rows : null;
    let current = { expires: 0, rows: new Map() };
    if (replay) {
      const prior = Math.max(...[...this.replayEvaluations].filter(([at, entry]) => at < replayAt && entry.rows.size).map(([at]) => at));
      previous = this.replayEvaluations.get(prior)?.rows;
      current = this.replayEvaluations.get(replayAt) ?? current;
      this.replayEvaluations.delete(replayAt);
      this.replayEvaluations.set(replayAt, current);
      if (this.replayEvaluations.size > REPLAY_RESULT_LIMIT) this.replayEvaluations.delete(this.replayEvaluations.keys().next().value);
    }
    const replaySymbol = replay ? this.replaySymbol : null;
    const priorityRows = previous ?? (replay ? current.rows : null);
    prioritizeTradeMarkets(universe, priorityRows, this.gates, replaySymbol);
    let processed = 0;
    let lastProgress = performance.now();
    const matchesSoFar = [];
    let renderedMatches = 0;
    let watching = 0;
    const watchSummary = () => watching ? ` · ${watching} forming` : '';
    const showProgress = () => {
      this.status.textContent = `${prefix()}${tf} candles · Checked ${processed} of ${universe.length} markets · ${matchesSoFar.length} matched${watchSummary()}${stockNotice}`;
      this.showScanProgress(processed, universe.length);
    };
    showProgress();
    let next = 0;
    const totals = new Map();
    const step = SCREENER_INTERVALS[tf];
    const evaluate = async (item) => {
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
      if (prepared.status) return prepared;
      const market = { ...prepared.market, symbol: item.full, group: item.group };
      try {
        const response = await engine().run(strategy.code, prepared.bars, {}, { screenerMode: 'scan', market, gateKeys });
        const scan = response.screener.scan;
        return { ...scan, observation: { ...prepared.observation, ...scan.observation } };
      } catch (error) {
        return { status: 'error', detail: error.message, observation: prepared.observation };
      }
    };
    // Keep chart traffic responsive while the screener collects candle snapshots.
    const worker = async (end) => {
      while (!signal.aborted && next < end) {
        const item = universe[next++];
        const cached = replay ? current.rows.get(item.full) : null;
        const result = cached ?? await evaluate(item);
        if (signal.aborted) return;
        if (replay) current.rows.set(item.full, result);
        else if (result.status === 'match' || result.status === 'no-setup') {
          current.expires = Date.now() + CACHE_TTL_MS;
          current.rows.set(item.full, result);
          this.liveCandidates = current;
        }
        totals.set(result.status, (totals.get(result.status) ?? 0) + 1);
        if (result.reason === 'replay-unconfirmed') totals.set(result.reason, (totals.get(result.reason) ?? 0) + 1);
        const row = { ...item, ...result };
        results.set(item.full, row);
        if (result.status === 'match') matchesSoFar.push(row);
        if (result.observation?.watchLabel) watching++;
        processed++;
        if (processed === 1 || item === universe[0] || item.full === this.replaySymbol || performance.now() - lastProgress >= 500) {
          lastProgress = performance.now();
          showProgress();
          if (replay || gateKeys.length) this.renderResults(results.values(), REPLAY_PREVIEW_ROWS);
          else if (renderedMatches < matchesSoFar.length) {
            this.renderResults(matchesSoFar);
            renderedMatches = matchesSoFar.length;
          }
        }
      }
    };
    const runBatch = (end) => Promise.all(Array.from({ length: Math.min(4, end - next) }, () => worker(end)));
    const priorityCount = universe.filter(({ full }) => priorityRows?.get(full)?.status === 'match').length;
    if (priorityCount) {
      await runBatch(priorityCount);
      if (signal.aborted) return;
      showProgress();
      this.renderResults(results.values(), REPLAY_PREVIEW_ROWS);
    }
    await runBatch(universe.length);
    if (signal.aborted) return;

    this.showScanProgress(processed, universe.length);
    this.results = results;
    this.renderResults();
    const checked = (totals.get('match') ?? 0) + (totals.get('no-setup') ?? 0);
    const warming = totals.get('warming') ?? 0;
    const skipped = (totals.get('stale') ?? 0) + (totals.get('delayed') ?? 0);
    const matches = totals.get('match') ?? 0;
    const errors = totals.get('error') ?? 0;
    const qualifiers = matches ? `${matches} matched`
      : checked ? 'No markets matched' : errors ? 'Strategy evaluation failed' : warming ? 'Waiting for session candles'
        : replay ? 'No replay data to evaluate' : 'No fresh markets to evaluate';
    const context = !server ? ' · Stock and futures data require the Wickline server' : '';
    const clock = replay ? prefix() : `${timeLabel(Math.floor(Date.now() / 1000))} · `;
    const evaluated = replay ? 'evaluated in replay' : 'evaluated with fresh data';
    const skippedLabel = replay ? 'missing recent candles' : 'stale or delayed';
    const unconfirmed = totals.get('replay-unconfirmed') ?? 0;
    const replayNotice = unconfirmed ? ` · Server did not confirm the replay time for ${unconfirmed} markets` : '';
    this.status.textContent = `${clock}${tf} candles · ${qualifiers}${watchSummary()} · ${checked} ${evaluated}${warming ? ` · ${warming} waiting for candles` : ''} · ${totals.get('closed') ?? 0} closed · ${skipped} ${skippedLabel} · ${totals.get('unavailable') ?? 0} unavailable${errors ? ` · ${errors} strategy errors` : ''}${context}${stockNotice}${replayNotice}`;
    if (!replay) this.timer = setTimeout(() => this.scan(), REFRESH_MS);
  }

  renderResults(rowsToShow = this.results.values(), limit = Infinity) {
    const gates = this.gates;
    const ranked = [...rowsToShow].sort((a, b) => compareTradeRows(a, b, gates)).slice(0, limit);
    const activeGate = ranked.length ? gatesPassed(ranked[0]) : 0;
    const showRatio = !gates.some(({ key }) => key === 'ratio');
    const showVolume = this.useRelativeVolume !== false && !gates.some(({ key }) => key === 'relativeVolume');
    const gateHeaders = gates.map((gate, i) => `<th scope="col" title="Gate ${i + 1}"${i === activeGate
      ? ` class="sorted ${gate.format === 'check' ? '' : gate.order}" aria-sort="other"` : ''}>${esc(gate.label)}</th>`).join('');
    const scroll = this.body.scrollTop;
    const focused = this.body.contains(document.activeElement) ? document.activeElement.dataset.openSymbol : null;
    const rows = ranked.map((row, index) => {
      const { setup, observation } = row;
      const side = setup?.direction === 1 ? 'Long' : setup?.direction === -1 ? 'Short' : '';
      const label = setup?.label || ({ 'opening-retest': 'Opening retest', 'range-break': 'Range break' })[setup?.kind];
      const warmup = row.reason === 'opening-warmup' && Number.isInteger(observation?.completedCandles)
        ? `${observation.completedCandles} of ${OPENING_RANGE_MIN_CANDLES} session candles closed` : null;
      const failed = row.gates?.at(-1)?.passed === false ? gates[gatesPassed(row)] : null;
      const state = setup ? [side, label].filter(Boolean).join(' · ') || 'Matched'
        : observation?.watchLabel || (warmup ?? (row.reason === 'filtered' && failed ? `${failed.label} gate failed` : REASON[row.reason]) ?? STATUS[row.status]);
      const price = setup?.entry ?? observation?.price;
      const volume = setup?.relativeVolume ?? observation?.relativeVolume;
      const ratio = setup?.ratio ?? observation?.ratio;
      const signalAt = setup?.signalAt ?? observation?.signalAt;
      const candleTime = signalAt == null ? '—' : this.resultsReplayOffset == null ? timeLabel(signalAt)
        : formatReplayTime(signalAt, this.resultsReplayOffset).slice(-5);
      const gateCells = gates.map((gate, i) => {
        const outcome = row.gates?.[i];
        const state = !outcome ? 'Not evaluated' : outcome.passed ? 'Passed' : 'Failed';
        return `<td class="${outcome?.passed ? 'up' : outcome ? '' : 'muted'}" title="${state}">${gateText(gate, outcome)}</td>`;
      }).join('');
      return `<tr${setup && index === 0 ? ' class="current"' : ''} data-scan-status="${row.status}">
        <td class="sc-sym"><b>${esc(displayTicker(row.full))}</b><span>${esc(row.name)} · ${esc(row.label)}</span></td>
        <td class="tf-result-icon">${resultIcon(row, gates.length)}</td>
        <td class="${side === 'Long' ? 'up' : side === 'Short' ? 'down' : setup ? 'hot' : 'muted'}"${row.detail ? ` title="${esc(row.detail)}"` : ''}>${esc(state)}</td>
        ${gateCells}
        <td>${Number.isFinite(price) ? formatPrice(price, setup?.precision ?? observation?.precision) : '—'}</td>
        <td>${Number.isFinite(setup?.stop) ? formatPrice(setup.stop, setup.precision ?? observation?.precision) : '—'}</td><td>${Number.isFinite(setup?.target) ? formatPrice(setup.target, setup.precision ?? observation?.precision) : '—'}</td>
        ${showRatio ? `<td>${Number.isFinite(ratio) ? `${fixed(ratio, 2)}R` : '—'}</td>` : ''}${showVolume ? `<td>${Number.isFinite(volume) ? `${fixed(volume, 2)}×` : '—'}</td>` : ''}
        <td class="${setup ? 'hot' : 'muted'}">${setup?.score ?? '—'}</td><td>${candleTime}</td>
        <td><button type="button" class="tb-btn" data-open-symbol="${esc(row.full)}">Open chart</button></td></tr>`;
    });
    this.body.innerHTML = `<table class="sc-table tf-scan-table"><thead><tr>
      <th>Market</th><th class="tf-result-icon" scope="col" aria-label="Strategy status"></th><th>Status / setup</th>${gateHeaders}<th title="Estimated entry for qualified setups, otherwise the latest closed candle">Price / entry</th><th>Stop</th><th>Target</th>
      ${showRatio ? '<th>Net R</th>' : ''}${showVolume ? '<th title="Relative volume reported by the strategy">Rel. vol.</th>' : ''}<th>Score</th><th>Candle closed</th><th></th>
      </tr></thead><tbody>${rows.join('')}</tbody></table>`;
    this.body.scrollTop = scroll;
    if (focused) this.body.querySelector(`[data-open-symbol="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }
}
