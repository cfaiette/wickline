import { apiUrl, dataMode } from './env.js';
import { esc } from './util.js';
import { locale } from './i18n.js';
import { optionsUnderlying } from './options.js';

const DAY = 86400;
const MAX_SYMBOLS = 12;
const MAX_CHAIN_AGE_MS = 120000;
const REFRESH_MS = 60000;
const money = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' });
const date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const clock = new Intl.DateTimeFormat(locale, { timeStyle: 'short' });
const eligible = (symbol) => /^YAHOO:[A-Z][A-Z0-9.-]{0,9}$/.test(symbol ?? '');
const positive = (value) => Number.isFinite(value) && value > 0;

export function optionExpiries(expiries, now, minDays, maxDays) {
  const center = (minDays + maxDays) / 2;
  return expiries.filter(({ at }) => (at - now) / DAY >= minDays && (at - now) / DAY <= maxDays)
    .sort((a, b) => Math.abs((a.at - now) / DAY - center) - Math.abs((b.at - now) / DAY - center)).slice(0, 3);
}

export function findDebitSpreads(chain, { direction, target, invalidation, movePct, fee, maxSpread, now = Date.now() }) {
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
  const side = direction > 0 ? 'call' : 'put';
  const legs = [];
  for (const row of chain.rows) {
    const leg = row[side];
    if (!leg?.standard || !positive(row.strike) || !positive(leg.bid) || !positive(leg.ask) || leg.ask < leg.bid) continue;
    const width = leg.ask - leg.bid;
    if (width / ((leg.ask + leg.bid) / 2) <= maxSpread / 100) legs.push({ ...leg, strike: row.strike, width });
  }
  if (legs.length < 2) return { reason: 'Too few standard legs with tight two-sided quotes', rows: [] };
  const near = [...legs].sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot)).slice(0, 8);
  const rows = [];
  for (const long of near) for (const short of legs) {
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
    const stress = (long.width + short.width) * chain.multiplier / 2;
    const events = [['Earnings', chain.underlying.earningsAt], ['Ex-dividend', chain.underlying.exDividendAt]]
      .filter(([, at]) => at >= now / 1000 && at <= chain.expiresAt).map(([name, at]) => `${name} ${date.format(at * 1000)}`);
    rows.push({ full: chain.symbol, expiry: chain.expiry, expiresAt: chain.expiresAt, direction, long, short, spot, target: projected,
      entry, maxLoss, maxProfit, breakeven: long.strike + direction * maxLoss / chain.multiplier, targetPnl, stressedPnl: targetPnl - stress,
      invalidationPnl: Number.isFinite(invalidation) ? payoff(invalidation) : null, ratio: targetPnl / maxLoss, updated: chain.updated, events });
  }
  rows.sort(compareSpreads);
  return { reason: rows.length ? '' : 'No spread breaks even by the scenario target', rows: rows.slice(0, 3) };
}

const compareSpreads = (a, b) => Number(b.stressedPnl > 0) - Number(a.stressedPnl > 0) || b.ratio - a.ratio || a.maxLoss - b.maxLoss;

export class OptionFinder {
  constructor(el, { onPick, getChartSymbol, getWatchlist, getTradeSetups }) {
    this.el = el;
    this.onPick = onPick;
    this.getChartSymbol = getChartSymbol;
    this.getWatchlist = getWatchlist;
    this.getTradeSetups = getTradeSetups;
    this.enabled = true;
    this.el.innerHTML = `<div class="sc-filters tf-scan-controls">
      <label>Markets <select data-of="source" class="select"><option value="watch">Watchlist</option><option value="chart">Active chart</option><option value="trades">Trade Finder matches</option></select></label>
      <label data-of-direction>Strategy <select data-of="direction" class="select"><option value="1">Bull call debit spread</option><option value="-1">Bear put debit spread</option></select></label>
      <label data-of-scenario>Target move % <input data-of="movePct" aria-label="Target move percent" type="number" min="0.1" max="50" step="0.1" value="3" required></label>
      <label>Expiry days <input data-of="minDays" aria-label="Minimum expiry days" type="number" min="1" max="365" value="14" required>–<input data-of="maxDays" aria-label="Maximum expiry days" type="number" min="1" max="365" value="45" required></label>
      <label>Max leg spread % <input data-of="maxSpread" type="number" min="1" max="100" value="25" required></label>
      <label>Fee / contract $ <input data-of="fee" type="number" min="0" max="100" step="0.01" value="0.65" required></label>
      <button class="tb-btn tf-scan-toggle" type="button" data-of-toggle role="switch" aria-label="Scan" aria-checked="true"><span class="tf-scan-switch" aria-hidden="true"></span><span data-of-label>Scan On</span></button>
    </div>
    <div class="tf-scan-status muted"><div class="tf-scan-status-line"><span class="spinner tf-scan-spinner" aria-hidden="true" hidden></span><span role="status"></span></div><progress class="tf-scan-progress" aria-label="Option scan progress" hidden></progress></div>
    <div class="sc-table-wrap of-results"></div>
    <div class="tf-scan-note muted">Yahoo chain snapshots may be delayed. Chain fetch time is available. Quote age and size are unknown. P&amp;L uses expiration scenarios with estimated fees.</div>`;
    this.status = el.querySelector('[role="status"]');
    this.spinner = el.querySelector('.spinner');
    this.progress = el.querySelector('progress');
    this.body = el.querySelector('.of-results');
    this.toggle = el.querySelector('[data-of-toggle]');
    this.toggle.addEventListener('click', () => {
      this.enabled = !this.enabled;
      this.toggle.setAttribute('aria-checked', String(this.enabled));
      this.toggle.querySelector('[data-of-label]').textContent = this.enabled ? 'Scan On' : 'Scan Off';
      if (this.enabled) this.scan();
      else { this.stop(); this.status.textContent = 'Scan Off · Showing the last scan'; }
    });
    el.addEventListener('change', (event) => { if (event.target.dataset.of) this.scan(); });
    this.body.addEventListener('click', (event) => {
      const button = event.target.closest('[data-of-chart]');
      if (button) this.onPick(button.dataset.ofChart);
    });
  }

  open() { this.active = true; this.scan(); }
  close() { this.active = false; this.stop(); }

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
    if (!response.ok) throw new Error(`Options request failed (${response.status})`);
    return response.json();
  }

  async scan() {
    if (!this.active) return;
    this.stop();
    const value = (key) => this.el.querySelector(`[data-of="${key}"]`).value;
    const source = value('source');
    const trades = source === 'trades';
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
    const candidates = new Map();
    const inputs = trades ? this.getTradeSetups() : (source === 'chart' ? [optionsUnderlying(this.getChartSymbol())] : this.getWatchlist()).map((full) => ({ full }));
    for (const { full, setup } of inputs) if (eligible(full) && !candidates.has(full)) candidates.set(full, setup);
    const universe = [...candidates].slice(0, MAX_SYMBOLS);
    this.body.innerHTML = '';
    if (!universe.length) {
      this.status.textContent = trades ? 'No recent live Trade Finder matches. Scan Trade Finder first.' : 'Choose a U.S. stock or ETF chart, or add one to your watchlist.';
      return;
    }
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
    this.progress.hidden = false;
    this.progress.max = universe.length;
    this.progress.value = 0;
    const results = [];
    const rejected = [];
    let next = 0;
    let checked = 0;
    const worker = async () => {
      while (!signal.aborted && next < universe.length) {
        const [full, setup] = universe[next++];
        try {
          const base = await this.chain(full, signal);
          const market = base.underlying?.marketState;
          const closed = market && market !== 'REGULAR';
          const expiries = closed ? [] : optionExpiries(base.expiries ?? [], Date.now() / 1000, config.minDays, config.maxDays);
          let reason = closed ? 'Outside the regular session' : base.none ? 'No listed options' : 'No expiries in range';
          const found = [];
          for (const { t } of expiries) {
            if (signal.aborted) return;
            try {
              const chain = t === base.expiry ? base : await this.chain(full, signal, t);
              if (chain.expiry !== t) { reason = 'Requested expiry unavailable'; continue; }
              const evaluated = findDebitSpreads(chain, { ...config, direction: setup?.direction ?? config.direction,
                target: setup?.target, invalidation: setup?.stop });
              found.push(...evaluated.rows);
              if (evaluated.reason) reason = evaluated.reason;
            } catch (error) {
              if (signal.aborted) return;
              reason = error.name === 'TimeoutError' ? 'Chain request timed out' : error.message;
            }
          }
          if (!found.length) rejected.push([full, reason]);
          results.push(...found.sort(compareSpreads).slice(0, 3));
        } catch (error) {
          if (signal.aborted) return;
          rejected.push([full, error.name === 'TimeoutError' ? 'Chain request timed out' : error.message]);
        }
        if (signal.aborted) return;
        this.progress.value = ++checked;
        this.status.textContent = `Checked ${checked} of ${universe.length} underlyings · ${results.length} spreads${candidates.size > MAX_SYMBOLS ? ` · First ${MAX_SYMBOLS} eligible symbols` : ''}`;
        this.render(results, rejected);
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, universe.length) }, worker));
    if (signal.aborted) return;
    this.spinner.hidden = true;
    if (!trades) this.timer = setTimeout(() => this.scan(), REFRESH_MS);
  }

  render(results, rejected) {
    const expanded = new Set([...this.body.querySelectorAll('details[open]')].map((el) => el.dataset.spread));
    const rows = [...results].sort(compareSpreads).map((row) => {
      const key = `${row.long.symbol}/${row.short.symbol}`;
      const leg = (contract, side) => `<button type="button" class="link-btn" data-of-chart="YAHOO:${esc(contract.symbol)}">${side} ${esc(contract.symbol)}</button> ${money.format(contract.bid)} bid / ${money.format(contract.ask)} ask`;
      return `<tr><td><button class="link-btn" type="button" data-of-chart="${esc(row.full)}">${esc(row.full.slice(6))}</button></td>
        <td><details data-spread="${esc(key)}"${expanded.has(key) ? ' open' : ''}><summary>${row.direction > 0 ? 'Bull call' : 'Bear put'} · ${row.long.strike} / ${row.short.strike}</summary>
        <div>${leg(row.long, 'Buy')}</div><div>${leg(row.short, 'Sell')}</div><div>Underlying ${money.format(row.spot)}${row.invalidationPnl == null ? '' : ` · Invalidation P&amp;L ${money.format(row.invalidationPnl)}`}</div></details></td>
        <td>${date.format(row.expiry * 1000)}</td><td>${money.format(row.entry)}</td><td>${money.format(row.breakeven)}</td><td>${money.format(row.maxProfit)}</td><td>${money.format(row.maxLoss)}</td>
        <td>${money.format(row.target)}</td><td class="up">${money.format(row.targetPnl)}</td><td>${row.ratio.toFixed(2)}R</td><td>${money.format(row.stressedPnl)}</td>
        <td>${esc(row.events.join(' · ') || 'No event supplied')}</td><td>${clock.format(row.updated)}</td></tr>`;
    }).join('');
    this.body.innerHTML = `${rows ? `<table class="sc-table tf-scan-table of-table"><thead><tr><th>Symbol</th><th>Spread</th><th>Expiry</th><th>Est. debit</th>
      <th>Breakeven</th><th>Max profit</th><th>Max loss</th><th>Target</th><th>Target P&amp;L</th><th title="Target P&amp;L divided by maximum loss">Target R</th><th title="Target P&amp;L after adding half the combined leg widths to the modeled debit">Stressed P&amp;L</th><th>Events</th><th>Chain fetched</th></tr></thead><tbody>${rows}</tbody></table>` : ''}
      ${rejected.length ? `<details class="of-skipped" data-spread="skipped"${expanded.has('skipped') || !rows ? ' open' : ''}><summary>${rejected.length} skipped underlyings</summary><ul>${rejected.map(([full, reason]) => `<li>${esc(full.slice(6))} · ${esc(reason)}</li>`).join('')}</ul></details>` : ''}`;
  }
}
