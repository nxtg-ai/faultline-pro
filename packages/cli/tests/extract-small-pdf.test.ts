// @vitest-environment node
/** A small PDF is read wherever its bytes lie in memory. */
import { describe, expect, it } from 'vitest';
import { extractTextFromBuffer } from '../cli/extract.js';

const PDF = (() => {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', '<< /Length 47 >>\nstream\nBT /F1 12 Tf 20 200 Td (It rose 5 percent.) Tj ET\nendstream', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let out = '%PDF-1.4\n';
  const at = objects.map((body, i) => { const start = out.length; out += `${i + 1} 0 obj\n${body}\nendobj\n`; return start; });
  const start = out.length;
  return `${out}xref\n0 6\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
})();

describe('a small PDF', () => {
  it('is read from the middle of a larger block of memory', async () => {
    const block = Buffer.alloc(PDF.length + 200, 0x41);
    block.write(PDF, 100, 'latin1');
    expect(await extractTextFromBuffer(block.subarray(100, 100 + PDF.length), 'application/pdf')).toBe('It rose 5 percent.');
  });
});
