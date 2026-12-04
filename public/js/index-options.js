// Supported cash-settled index families and their listed option roots.
export const INDEX_OPTION_ROOTS = {
  '^SPX': { SPX: 'AM', SPXO: 'AM', SPXW: 'PM' },
  '^XSP': { XSP: 'PM' },
  '^NDX': { NDX: 'AM', NDXP: 'PM' },
  '^XND': { XND: 'PM' },
  '^RUT': { RUT: 'AM', RUTW: 'PM' },
  '^DJX': { DJX: 'AM', DJXW: 'PM' },
};

export const INDEX_OPTION_SYMBOLS = Object.keys(INDEX_OPTION_ROOTS).map((ticker) => `YAHOO:${ticker}`);

export function indexOptionUnderlying(full) {
  if (full === 'YAHOO:^GSPC' || full === 'YAHOO:^SPXW') return 'YAHOO:^SPX';
  if (full === 'YAHOO:^NDXP') return 'YAHOO:^NDX';
  if (full === 'YAHOO:^RUTW') return 'YAHOO:^RUT';
  if (full === 'YAHOO:^DJXW') return 'YAHOO:^DJX';
  return full;
}
