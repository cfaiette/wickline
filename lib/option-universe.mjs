// OCC's public Directory of Listed Products, downloaded as tab-separated text.
const DIRECTORY_URL = 'https://marketdata.theocc.com/daily-delo-download';
const REFRESH_MS = 6 * 60 * 60 * 1000;
const RETRY_MS = 15 * 60 * 1000;
const NEW_YORK_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});
const CLASS_SHARES = new Map([
  ['BFA', 'BF-A'], ['BFB', 'BF-B'], ['BRKA', 'BRK-A'], ['BRKB', 'BRK-B'],
  ['HEIA', 'HEI-A'], ['LENB', 'LEN-B'], ['MOGA', 'MOG-A'], ['MOGB', 'MOG-B'], ['UHALB', 'UHAL-B'],
]);

export function parseOptionUniverse(text) {
  const symbols = new Set();
  for (const line of text.split(/\r?\n/)) {
    const [, underlying, , exchanges, , type] = line.split('\t').map((field) => field.trim());
    if (type !== 'EU' || !exchanges || !underlying) continue;
    const symbol = CLASS_SHARES.get(underlying) ?? underlying.replace(/[./]/g, '-');
    if (/^[A-Z][A-Z0-9-]{0,9}$/.test(symbol)) symbols.add(symbol);
  }
  return [...symbols].sort();
}

async function downloadOptionUniverse(now, fetchImpl) {
  const date = new Date(`${NEW_YORK_DATE.format(now)}T00:00:00Z`);
  // Today's report may not be published yet. Look back across weekends and market holidays.
  for (let checked = 0; checked < 5; date.setUTCDate(date.getUTCDate() - 1)) {
    if (date.getUTCDay() === 0 || date.getUTCDay() === 6) continue;
    checked++;
    const reportDate = date.toISOString().slice(0, 10);
    const query = new URLSearchParams({ reportDate: reportDate.replaceAll('-', ''), format: 'txt' });
    const response = await fetchImpl(`${DIRECTORY_URL}?${query}`, { signal: AbortSignal.timeout(5000) });
    if (response.status === 404) continue;
    if (!response.ok) throw new Error(`OCC directory request failed (${response.status})`);
    const symbols = parseOptionUniverse(await response.text());
    if (symbols.length >= 100) return { reportDate, symbols };
  }
  throw new Error('No recent OCC options directory is available');
}

let directory;
let refreshAt = 0;
let pending;

export function optionUniverse({ now = Date.now(), fetchImpl = globalThis.fetch } = {}) {
  if (directory && refreshAt > now) return Promise.resolve(directory);
  pending ??= downloadOptionUniverse(now, fetchImpl).then((value) => {
    directory = value;
    refreshAt = now + REFRESH_MS;
    return directory;
  }).catch((error) => {
    if (!directory) throw error;
    refreshAt = now + RETRY_MS;
    return directory;
  }).finally(() => { pending = null; });
  return pending;
}
