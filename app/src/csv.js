// Spreadsheet-safe CSV serialization shared by backtest and session exports.
// Real numbers stay numeric (including negative P/L), while external text
// fields are neutralized against spreadsheet formula interpretation.
const RAW = Symbol('csv raw cell');
const FORMULA_START = /^(?:[=+\-@]|[\t\r\n])/;
const FORMULA_AFTER_SPACE = /^\s+[=+\-@]/;

export const csvRaw = value => ({ [RAW]: true, text: value == null ? '' : String(value) });

function neutralize(text) {
  if (!text) return text;
  return FORMULA_START.test(text) || FORMULA_AFTER_SPACE.test(text) ? "'" + text : text;
}

export function csvCell(value) {
  let text;
  if (value && typeof value === 'object' && value[RAW]) text = value.text;
  else if (typeof value === 'number') text = String(value);
  else if (value == null) text = '';
  else if (typeof value === 'boolean') text = String(value);
  else text = neutralize(String(value));
  const quote = /[",\r\n]/.test(text) || /^\s|\s$/.test(text);
  return quote ? '"' + text.replace(/"/g, '""') + '"' : text;
}

export const csvLine = (cells, separator = ',') => cells.map(csvCell).join(separator);
