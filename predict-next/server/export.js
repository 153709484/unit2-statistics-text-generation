/**
 * server/export.js — 会话导出
 * CSV 带 BOM，避免 Excel 打开中文乱码
 */

function cell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function toCsv(rows) {
  return '\uFEFF' + rows.map((r) => r.map(cell).join(',')).join('\r\n');
}

module.exports = { toCsv };
