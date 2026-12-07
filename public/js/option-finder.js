import { apiUrl, dataMode } from './env.js';
import { esc } from './util.js';
import { locale } from './i18n.js';
import { optionsUnderlying } from './options.js';
import { INDEX_OPTION_SYMBOLS } from './index-options.js';

const DAY = 86400;
const MAX_SYMBOLS = 12;
const MAX_EXPIRIES = 6;
const PREFERRED_EXPIRIES = 3;
const DEFAULT_MAX_LEG_SPREAD = 40;
const MIN_OPEN_INTEREST = 50;
const MIN_DAILY_VOLUME = 10;
const MAX_STRESS_FRACTION = 0.15;
const MIN_STRESSED_TARGET_R = 0.5;
const MAX_CHAIN_AGE_MS = 120000;
const REFRESH_MS = 60000;
const MARKET_REQUEST_INTERVAL_MS = 250;
const RATE_LIMIT_PAUSE_MS = 30000;
const RESULT_PAGE_SIZE = 100;
const money = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' });
const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const clock = new Intl.DateTimeFormat(locale, { timeStyle: 'short' });
const eligible = (symbol) => INDEX_OPTION_SYMBOLS.includes(symbol) || /^YAHOO:[A-Z][A-Z0-9.-]{0,9}$/.test(symbol ?? '');
const positive = (value) => Number.isFinite(value) && value > 0;
const tradedEnough = ({ oi, volume }) => oi >= MIN_OPEN_INTEREST || volume >= MIN_DAILY_VOLUME;

function waitForScan(ms, signal) {
  return new Promise((resolve) => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

export function optionExpiries(expiries, now, minDays, maxDays) {
  const center = (minDays + maxDays) / 2;
  const ranked = expiries.filter(({ at }) => (at - now) / DAY >= minDays && (at - now) / DAY <= maxDays)
    .sort((a, b) => Math.abs((a.at - now) / DAY - center) - Math.abs((b.at - now) / DAY - center));
  const preferred = ranked.slice(0, PREFERRED_EXPIRIES);
  // If the first pass is empty, try shorter expiries where the same move can clear breakeven.
  return preferred.concat(ranked.slice(PREFERRED_EXPIRIES).sort((a, b) => a.at - b.at)).slice(0, MAX_EXPIRIES);
}

export function findDebitSpreads(chain, options) {
  if (!INDEX_OPTION_SYMBOLS.includes(chain.symbol)) return evaluateDebitSpreads(chain, options);
  if (!Array.isArray(chain.indexSeries)) return { reason: 'Restart or update Wickline to scan index options', rows: [] };
  const now = options.now ?? Date.now();
  const reasons = new Set();
  const rows = [];
  for (const series of chain.indexSeries) {
    const days = (series.expiresAt - now / 1000) / DAY;
    if (!(series.tradeUntil > now / 1000) || days < (options.minDays ?? 0) || days > (options.maxDays ?? Infinity)) continue;
    const evaluated = evaluateDebitSpreads({ ...chain, ...series }, { ...options, now });
    rows.push(...evaluated.rows);
    if (evaluated.reason) reasons.add(evaluated.reason);
  }
  rows.sort(compareSpreads);
  return { reason: rows.length ? '' : [...reasons].join(' · ') || 'No tradable index series in the expiry range', rows: rows.slice(0, 3) };
}

function evaluateDebitSpreads(chain, { direction, target, invalidation, movePct, fee, maxSpread = DEFAULT_MAX_LEG_SPREAD,
  quality = 'standard', now = Date.now() }) {
  const selective = quality === 'selective';
  const spot = chain.underlying?.price;
  if (chain.source !== 'yahoo' || chain.multiplier !== 100 || chain.underlying?.currency !== 'USD' || !positive(spot)) {
    return { reason: 'Unsupported chain', rows: [] };
  }
  if (!Number.isFinite(chain.updated) || chain.updated > now || now - chain.updated > MAX_CHAIN_AGE_MS) {
    return { reason: 'Chain snapshot too old', rows: [] };
  }
  if (!Number.isFinite(chain.expiresAt) || chain.expiresAt <= now / 1000) return { reason: 'Expired or unknown expiry', rows: [] };
  if (chain.underlying.marketState && chain.underlying.marketState !== 'REGULAR') {
    return { reason: 'Outside the regular session', rows: [] };
  }
  const projected = target ?? spot * (1 + direction * movePct / 100);
  if (!positive(projected) || direction * (projected - spot) <= 0 || (Number.isFinite(invalidation) && direction * (spot - invalidation) <= 0)) {
    return { reason: 'Underlying setup no longer valid', rows: [] };
  }
  const beforeExpiry = (at) => at >= now / 1000 && at <= chain.expiresAt;
  if (selective && beforeExpiry(chain.underlying.earningsAt)) return { reason: 'Earnings scheduled before expiry', rows: [] };
  const expectedMove = chain.stats?.sigmaMove;
  if (selective && !positive(expectedMove)) return { reason: 'No implied move available for this expiry', rows: [] };
  const conservativeTarget = selective ? spot + direction * Math.min(Math.abs(projected - spot) / 2, expectedMove) : null;
  const events = [['Earnings', chain.underlying.earningsAt], ['Ex-dividend', chain.underlying.exDividendAt]]
    .filter(([, at]) => beforeExpiry(at)).map(([name, at]) => `${name} ${date.format(at * 1000)}`);
  const side = direction > 0 ? 'call' : 'put';
  const legs = [];
  let quoted = 0;
  for (const row of chain.rows) {
    const leg = row[side];
    if (!leg?.standard || !positive(row.strike) || !positive(leg.bid) || !positive(leg.ask) || leg.ask < leg.bid) continue;
    quoted++;
    const width = leg.ask - leg.bid;
    const spreadPct = width / ((leg.ask + leg.bid) / 2) * 100;
    if (spreadPct <= maxSpread) legs.push({ ...leg, strike: row.strike, width, spreadPct });
  }
  if (quoted < 2) return { reason: 'Too few standard contracts with usable bids and asks', rows: [] };
  if (legs.length < 2) return { reason: `Too few legs within the ${maxSpread}% bid–ask limit`, rows: [] };
  const usable = selective ? legs.filter(tradedEnough) : legs;
  if (usable.length < 2) return { reason: `Too few legs with ${MIN_OPEN_INTEREST} open interest or ${MIN_DAILY_VOLUME} daily volume`, rows: [] };
  const near = usable.filter(({ strike }) => direction * ((conservativeTarget ?? projected) - strike) > 0)
    .sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot)).slice(0, 8);
  if (selective && !near.length) return { reason: 'No eligible long strike pays off at the smaller move', rows: [] };
  const rows = [];
  let reachedTarget = false;
  let passedCosts = false;
  for (const long of near) for (const short of usable) {
    const width = direction * (short.strike - long.strike);
    if (width <= 0) continue;
    const debit = (long.ask - short.bid) * chain.multiplier;
    const entry = debit + 2 * fee;
    const maxLoss = debit + 4 * fee; // includes a reserve for two closing leg fees
    const maxProfit = width * chain.multiplier - maxLoss;
    if (debit <= 0 || maxProfit <= 0) continue;
    const payoff = (price) => Math.min(width, Math.max(0, direction * (price - long.strike))) * chain.multiplier - maxLoss;
    const targetPnl = payoff(projected);
    if (targetPnl <= 0) continue;
    reachedTarget = true;
    const stress = (long.width + short.width) * chain.multiplier / 2;
    const stressedPnl = targetPnl - stress;
    const stressedRisk = maxLoss + stress;
    const stressedRatio = stressedPnl / stressedRisk;
    if (selective && (stress / maxLoss > MAX_STRESS_FRACTION || stressedRatio < MIN_STRESSED_TARGET_R)) continue;
    passedCosts = true;
    const conservativePnl = selective ? payoff(conservativeTarget) - stress : null;
    if (selective && conservativePnl <= 0) continue;
    const stressedBreakeven = long.strike + direction * stressedRisk / chain.multiplier;
    rows.push({ full: chain.symbol, expiry: chain.expiry, expiresAt: chain.expiresAt, root: chain.root, settlement: chain.settlement,
      direction, long, short, spot, target: projected,
      entry, maxLoss, maxProfit, breakeven: long.strike + direction * maxLoss / chain.multiplier, targetPnl, stressedPnl,
      conservativeTarget, conservativePnl, conservativeRatio: selective ? conservativePnl / stressedRisk : null,
      stressedRatio, stressedMovePct: Math.max(0, direction * (stressedBreakeven - spot)) / spot * 100,
      invalidationPnl: Number.isFinite(invalidation) ? payoff(invalidation) : null, ratio: targetPnl / maxLoss, updated: chain.updated, events });
  }
  rows.sort(compareSpreads);
  let reason = '';
  if (!rows.length) {
    if (passedCosts && selective) reason = 'No stressed profit at the smaller move';
    else if (selective && reachedTarget) reason = `Fill stress too high or stressed target payoff below ${MIN_STRESSED_TARGET_R}R`;
    else reason = selective ? 'No eligible spread reaches the scenario target' : 'No spread breaks even by the scenario target';
  }
  return { reason, rows: rows.slice(0, 3) };
}

const compareSpreads = (a, b) => {
  if (a.conservativeRatio != null && b.conservativeRatio != null) {
    return b.conservativeRatio - a.conservativeRatio || b.stressedRatio - a.stressedRatio || a.stressedMovePct - b.stressedMovePct;
  }
  return Number(b.stressedPnl > 0) - Number(a.stressedPnl > 0) || b.ratio - a.ratio || a.maxLoss - b.maxLoss;
};

export class OptionFinder {
  constructor(el, { onPick, getChartSymbol, getWatchlist, getTradeSetups, getScreenedStocks }) {
    this.el = el;
    this.onPick = onPick;
    this.getChartSymbol = getChartSymbol;
    this.getWatchlist = getWatchlist;
    this.getTradeSetups = getTradeSetups;
    this.getScreenedStocks = getScreenedStocks;
    this.enabled = true;
    this.el.innerHTML = `<div class="sc-filters tf-scan-controls">
      <label>Markets <select data-of="source" class="select"><option value="watch">Watchlist</option><option value="screened">Screened</option><option value="chart">Active chart</option><option value="trades">Trade Finder matches</option><option value="indexes">U.S. indexes</option><option value="all">All optionable U.S. stocks &amp; ETFs</option></select></label>
      <label data-of-direction>Strategy <select data-of="direction" class="select"><option value="1">Bull call debit spread</option><option value="-1">Bear put debit spread</option></select></label>
      <label>Quality <select data-of="quality" class="select" aria-describedby="of-quality-note"><option value="selective">Selective</option><option value="standard">Standard</option></select></label>
      <label data-of-scenario>Target move % <input data-of="movePct" aria-label="Target move percent" type="number" min="0.1" max="50" step="0.1" value="3" required></label>
      <label>Expiry days <input data-of="minDays" aria-label="Minimum expiry days" type="number" min="1" max="365" value="14" required>–<input data-of="maxDays" aria-label="Maximum expiry days" type="number" min="1" max="365" value="45" required></label>
      <label title="Maximum bid–ask width as a percentage of each leg’s midpoint">Max leg spread % <input data-of="maxSpread" type="number" min="1" max="100" value="${DEFAULT_MAX_LEG_SPREAD}" required></label>
      <label>Fee / contract $ <input data-of="fee" type="number" min="0" max="100" step="0.01" value="0.65" required></label>
      <button class="tb-btn tf-scan-toggle" type="button" data-of-toggle role="switch" aria-label="Scan" aria-checked="true"><span class="tf-scan-switch" aria-hidden="true"></span><span data-of-label>Scan On</span></button>
    </div>
    <div class="tf-scan-status muted"><div class="tf-scan-status-line"><span class="spinner tf-scan-spinner" aria-hidden="true" hidden></span><span role="status"></span></div><progress class="tf-scan-progress" aria-label="Option scan progress" hidden></progress></div>
    <div class="sc-table-wrap of-results"></div>
    <div class="tf-scan-note muted" id="of-quality-note"></div>`;
    this.note = el.querySelector('#of-quality-note');
    this.status = el.querySelector('[role="status"]');
    this.spinner = el.querySelector('.spinner');
    this.progress = el.querySelector('progress');
    this.body = el.querySelector('.of-results');
    this.toggle = el.querySelector('[data-of-toggle]');
    this.toggle.addEventListener('click', () => {
      this.setEnabled(!this.enabled);
      if (this.enabled) this.scan();
      else { this.stop(); this.status.textContent = 'Scan Off · Showing the last scan'; }
    });
    el.addEventListener('change', (event) => { if (event.target.dataset.of) this.scan(); });
    this.body.addEventListener('click', (event) => {
      const button = event.target.closest('[data-of-chart]');
      if (button) this.onPick(button.dataset.ofChart);
      if (event.target.closest('[data-of-more]')) {
        this.rowLimit += RESULT_PAGE_SIZE;
        this.render(this.results, this.rejected);
      }
    });
  }

  open() { this.active = true; this.scan(); }
  close() { this.active = false; this.stop(); }

  setEnabled(enabled) {
    this.enabled = enabled;
    this.toggle.setAttribute('aria-checked', String(enabled));
    this.toggle.querySelector('[data-of-label]').textContent = enabled ? 'Scan On' : 'Scan Off';
  }

  setReplay(replay) {
    if (this.replay === replay) return;
    this.replay = replay;
    if (this.active) this.scan();
  }

  stop() {
    this.controller?.abort();
    clearTimeout(this.timer);
    this.spinner.hidden = this.progress.hidden = true;
  }

  async chain(full, signal, expiry = null) {
    const query = new URLSearchParams({ symbol: full });
    if (expiry != null) query.set('expiry', expiry);
    const response = await fetch(apiUrl(`api/options?${query}`), { signal: AbortSignal.any([signal, AbortSignal.timeout(14000)]) });
    if (!response.ok) throw Object.assign(new Error(`Options request failed (${response.status})`), { status: response.status });
    return response.json();
  }

  async optionableSymbols(signal) {
    const response = await fetch(apiUrl('api/options/universe'), { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
    if (response.status === 404) throw new Error('This Wickline server is missing the options directory. Restart or update the server, then turn Scan On.');
    if (!response.ok) throw new Error(`Options directory unavailable (${response.status})`);
    const { symbols } = await response.json();
    if (!Array.isArray(symbols) || !symbols.length) throw new Error('No symbols in the options directory');
    return symbols.map((symbol) => `YAHOO:${symbol}`).filter(eligible);
  }

  async scan() {
    if (!this.active) return;
    this.stop();
    const value = (key) => this.el.querySelector(`[data-of="${key}"]`).value;
    const source = value('source');
    const quality = value('quality');
    this.note.textContent = quality === 'selective'
      ? `Both legs need ≥${MIN_OPEN_INTEREST} open interest or ≥${MIN_DAILY_VOLUME} daily volume. Skips known earnings before expiry. Extra fill cost must be ≤${MAX_STRESS_FRACTION * 100}% of max loss. Needs ≥${MIN_STRESSED_TARGET_R}R at target and a profit at half the target move, capped at the chain’s 1σ move, both after fill stress. P&L models expiry with estimated fees and delayed quotes. Use Trade Finder matches for a directional setup.`
      : 'P&L models expiry with estimated fees and delayed quotes. Quote age and size are unknown.';
    const trades = source === 'trades';
    const all = source === 'all';
    const screened = source === 'screened';
    const wide = all || screened;
    this.el.querySelector('[data-of-direction]').hidden = trades;
    this.el.querySelector('[data-of="movePct"]').disabled = trades;
    this.el.querySelector('[data-of-scenario]').hidden = trades;
    this.toggle.disabled = !!this.replay;
    if (this.replay) {
      this.body.innerHTML = '';
      this.status.textContent = 'Option Finder uses current chains. Exit Replay to scan.';
      return;
    }
    if (!this.enabled) { this.status.textContent = 'Scan Off'; return; }
    const config = Object.fromEntries(['direction', 'movePct', 'minDays', 'maxDays', 'maxSpread', 'fee'].map((key) => [key, Number(value(key))]));
    if (this.el.querySelector(':invalid') || config.minDays > config.maxDays) {
      this.status.textContent = 'Enter a valid scan range and fees.';
      this.body.innerHTML = '';
      return;
    }
    this.body.innerHTML = '';
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;
    this.status.textContent = 'Checking options data…';
    this.spinner.hidden = false;
    if (await dataMode() !== 'server') {
      if (!signal.aborted) { this.spinner.hidden = true; this.status.textContent = 'Option Finder requires the Wickline server.'; }
      return;
    }
    if (signal.aborted) return;
    let nextRequest = 0;
    let pausedUntil = 0;
    let scanProgress;
    let requestTurn = Promise.resolve();
    const loadChain = async (full, expiry = null) => {
      if (!wide) return this.chain(full, signal, expiry);
      for (let attempt = 0; ; attempt++) {
        requestTurn = requestTurn.then(async () => {
          while (Math.max(nextRequest, pausedUntil) > Date.now() && !signal.aborted) {
            await waitForScan(Math.max(nextRequest, pausedUntil) - Date.now(), signal);
          }
          nextRequest = Date.now() + MARKET_REQUEST_INTERVAL_MS;
        });
        await requestTurn;
        signal.throwIfAborted();
        try { return await this.chain(full, signal, expiry); }
        catch (error) {
          if (error.status !== 429 || attempt >= 2 || signal.aborted) throw error;
          pausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS;
          this.status.textContent = `${scanProgress ?? 'Checking options data'} · Yahoo rate limit, retrying in 30 seconds`;
        }
      }
    };

    const candidates = new Map();
    try {
      if (all) {
        this.status.textContent = 'Loading the OCC options directory…';
        const symbols = await this.optionableSymbols(signal);
        if (signal.aborted) return;
        const market = (await loadChain('YAHOO:SPY')).underlying?.marketState;
        if (signal.aborted) return;
        if (market && market !== 'REGULAR') throw new Error('The market-wide scan runs during the regular U.S. session');
        const listed = new Set(symbols);
        const priority = [optionsUnderlying(this.getChartSymbol()), ...this.getWatchlist()];
        for (const full of [...priority.filter((full) => listed.has(full)), ...symbols]) candidates.set(full, undefined);
      } else if (screened) {
        this.status.textContent = 'Loading screened stocks…';
        const { market, rows } = await this.getScreenedStocks(signal);
        if (signal.aborted) return;
        if (market !== 'us') throw new Error('Option Finder scans U.S. Stocks results. Select the U.S. market in the Stocks tab.');
        for (const { full } of rows) if (eligible(full)) candidates.set(full, undefined);
      } else {
        const symbols = source === 'indexes' ? INDEX_OPTION_SYMBOLS : source === 'chart' ? [this.getChartSymbol()] : this.getWatchlist();
        const inputs = trades ? this.getTradeSetups() : symbols.map((full) => ({ full }));
        for (const { full, setup } of inputs) {
          const underlying = optionsUnderlying(full);
          if (eligible(underlying) && !candidates.has(underlying)) candidates.set(underlying, setup);
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      this.spinner.hidden = true;
      this.setEnabled(false);
      this.status.textContent = error.status === 429 ? 'Yahoo is limiting options requests. Turn Scan On to retry.' : error.message;
      return;
    }
    const universe = wide ? [...candidates] : [...candidates].slice(0, MAX_SYMBOLS);
    if (!universe.length) {
      this.spinner.hidden = true;
      this.status.textContent = screened ? 'No eligible stocks match the current Stocks filters.'
        : trades ? 'No recent live Trade Finder matches. Scan Trade Finder first.'
          : 'Choose a U.S. stock, ETF, or supported index chart, or add one to your watchlist.';
      return;
    }
    this.progress.hidden = false;
    this.progress.max = universe.length;
    this.progress.value = 0;
    const results = this.results = [];
    const rejected = this.rejected = [];
    this.rowLimit = RESULT_PAGE_SIZE;
    let next = 0;
    let checked = 0;
    let lastRender = 0;
    let limitReached = false;
    const showProgress = () => {
      this.progress.value = checked;
      const cap = !wide && candidates.size > MAX_SYMBOLS ? ` · First ${MAX_SYMBOLS} eligible symbols` : '';
      scanProgress = `Checked ${checked.toLocaleString(locale)} of ${universe.length.toLocaleString(locale)} underlyings · ${results.length.toLocaleString(locale)} spreads${cap}`;
      if (pausedUntil <= Date.now()) this.status.textContent = scanProgress;
    };
    showProgress();
    const worker = async () => {
      while (!signal.aborted && next < universe.length) {
        const [full, setup] = universe[next++];
        try {
          const base = await loadChain(full);
          const market = base.underlying?.marketState;
          const closed = market && market !== 'REGULAR';
          // Yahoo lists expiry dates at the close. An AM series can still be inside the maximum.
          const maxDays = config.maxDays + (INDEX_OPTION_SYMBOLS.includes(full) ? 6.5 / 24 : 0);
          const expiries = closed ? [] : optionExpiries(base.expiries ?? [], Date.now() / 1000, config.minDays, maxDays);
          const reasons = new Set();
          const found = [];
          for (const [index, { t }] of expiries.entries()) {
            if (found.length && (wide || index >= PREFERRED_EXPIRIES)) break;
            if (signal.aborted) return;
            try {
              const chain = t === base.expiry ? base : await loadChain(full, t);
              if (chain.expiry !== t) { reasons.add('Requested expiry unavailable'); continue; }
              const evaluated = findDebitSpreads(chain, { ...config, quality, direction: setup?.direction ?? config.direction,
                target: setup?.target, invalidation: setup?.stop });
              found.push(...evaluated.rows);
              if (evaluated.reason) reasons.add(evaluated.reason);
            } catch (error) {
              if (signal.aborted) return;
              if (wide && error.status === 429) throw error;
              reasons.add(error.name === 'TimeoutError' ? 'Chain request timed out' : error.message);
            }
          }
          if (!found.length) rejected.push([full, [...reasons].join(' · ')
            || (closed ? 'Outside the regular session' : base.none ? 'No listed options' : 'No expiries in range')]);
          results.push(...found.sort(compareSpreads).slice(0, 3));
        } catch (error) {
          if (signal.aborted) return;
          if (wide && error.status === 429) { limitReached = true; controller.abort(); return; }
          rejected.push([full, error.name === 'TimeoutError' ? 'Chain request timed out' : error.message]);
        }
        if (signal.aborted) return;
        checked++;
        showProgress();
        if (!wide || Date.now() - lastRender >= 350) {
          lastRender = Date.now();
          this.render(results, rejected);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, universe.length) }, worker));
    if (!this.active || !this.enabled || this.controller !== controller || (signal.aborted && !limitReached)) return;
    this.spinner.hidden = true;
    if (wide) {
      this.setEnabled(false);
      this.render(results, rejected);
      this.status.textContent = `${scanProgress} · ${limitReached ? 'Yahoo rate limit, partial results' : 'Scan complete'}`;
    } else if (!trades) this.timer = setTimeout(() => this.scan(), REFRESH_MS);
  }

  render(results, rejected) {
    const expanded = new Set([...this.body.querySelectorAll('details[open]')].map((el) => el.dataset.spread));
    const selective = results[0]?.conservativeTarget != null;
    const rows = [...results].sort(compareSpreads).slice(0, this.rowLimit).map((row) => {
      const key = `${row.long.symbol}/${row.short.symbol}`;
      const leg = (contract, side) => `<button type="button" class="link-btn" data-of-chart="YAHOO:${esc(contract.symbol)}">${side} ${esc(contract.symbol)}</button> ${money.format(contract.bid)} bid / ${money.format(contract.ask)} ask (${contract.spreadPct.toFixed(1)}% spread)${selective ? ` · OI ${esc(contract.oi ?? '—')} · Vol ${esc(contract.volume ?? '—')}` : ''}`;
      return `<tr><td><button class="link-btn" type="button" data-of-chart="${esc(row.full)}">${esc(row.full.slice(6))}</button></td>
        <td><details data-spread="${esc(key)}"${expanded.has(key) ? ' open' : ''}><summary>${row.direction > 0 ? 'Bull call' : 'Bear put'} · ${row.long.strike} / ${row.short.strike}${row.root ? ` · ${esc(row.root)} ${esc(row.settlement)}` : ''}</summary>
        <div>${leg(row.long, 'Buy')}</div><div>${leg(row.short, 'Sell')}</div><div>Underlying ${money.format(row.spot)}${row.invalidationPnl == null ? '' : ` · Invalidation P&amp;L ${money.format(row.invalidationPnl)}`}</div></details></td>
        <td>${date.format(row.expiry * 1000)}</td>${selective ? `<td class="up" title="Stressed P&amp;L at ${money.format(row.conservativeTarget)}">${money.format(row.conservativePnl)} · ${row.conservativeRatio.toFixed(2)}R</td><td>${row.stressedMovePct.toFixed(2)}%</td>` : ''}
        <td>${money.format(row.entry)}</td><td>${money.format(row.breakeven)}</td><td>${money.format(row.maxProfit)}</td><td>${money.format(row.maxLoss)}</td>
        <td>${money.format(row.target)}</td><td class="up">${money.format(row.targetPnl)}</td><td>${(selective ? row.stressedRatio : row.ratio).toFixed(2)}R</td><td>${money.format(row.stressedPnl)}</td>
        <td>${esc(row.events.join(' · ') || 'No event supplied')}</td><td>${clock.format(row.updated)}</td></tr>`;
    }).join('');
    const selectiveHeaders = selective ? `<th title="Expiration P&amp;L at the smaller move after fill stress, shown in dollars and as a multiple of stressed risk">Smaller move P&amp;L</th>
      <th title="Favorable move needed from spot to break even after fill stress">Move to breakeven</th>` : '';
    this.body.innerHTML = `${rows ? `<table class="sc-table tf-scan-table of-table"><thead><tr><th>Symbol</th><th>Spread</th><th>Expiry</th>${selectiveHeaders}<th>Est. debit</th>
      <th>Breakeven</th><th>Max profit</th><th>Max loss</th><th>Target</th><th>Target P&amp;L</th><th>${selective ? 'Stressed target R' : 'Target R'}</th><th title="Target P&amp;L after adding half the combined leg widths to the modeled debit">Stressed P&amp;L</th><th>Events</th><th>Chain fetched</th></tr></thead><tbody>${rows}</tbody></table>` : ''}
      ${results.length > this.rowLimit ? `<div class="of-skipped"><button class="tb-btn" type="button" data-of-more>Show more spreads (${this.rowLimit.toLocaleString(locale)} of ${results.length.toLocaleString(locale)})</button></div>` : ''}
      ${rejected.length ? `<details class="of-skipped" data-spread="skipped"${expanded.has('skipped') || !rows ? ' open' : ''}><summary>${rejected.length.toLocaleString(locale)} skipped underlyings</summary><ul>${rejected.slice(0, 20).map(([full, reason]) => `<li>${esc(full.slice(6))} · ${esc(reason)}</li>`).join('')}</ul>${rejected.length > 20 ? '<div>Showing the first 20 skips.</div>' : ''}</details>` : ''}`;
  }
}
