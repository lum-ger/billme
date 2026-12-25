const looksLikeFormattedAmount = (text: string): boolean =>
  /^-?(?:\d{1,3}(?:\.\d{3})*|\d+)(?:,\d{2})$/.test(text.trim());

/**
 * Text a spreadsheet shows instead of running: a cell starting with = + - or @ gets a leading apostrophe.
 * Not for DATEV files or audit exports, whose text has to stay as recorded.
 */
export const spreadsheetSafeText = (text: string): string => {
  const formula = text.match(/^(\s*)([=+@-])/);
  return formula && !looksLikeFormattedAmount(text)
    ? `${formula[1]}'${text.slice(formula[1].length)}`
    : text;
};
