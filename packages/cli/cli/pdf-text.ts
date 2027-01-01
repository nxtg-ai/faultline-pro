/** Standard-font PDFs cannot carry every Unicode scalar. Map the ones that matter; replace the rest. */
export function pdfSafe(s: string): string {
  return s
    .replace(/\u2014|\u2013/g, '-')
    .replace(/\u2018|\u2019/g, "'")
    .replace(/\u201C|\u201D/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/\u2022/g, '*')
    .replace(/[^\n\r\t\x20-\x7E\u00A0-\u00FF]/g, '?');
}
