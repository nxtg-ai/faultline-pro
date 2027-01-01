/** Uploaded files are read in a process of their own: one that is too much ends that process, not the server. */
// Validates: GoPMO 1.18.11.41
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import PDFDocument from 'pdfkit';
import { buildServer } from '../src/server.js';
import { readFilesApart, textOfFile, warnWithoutLanguageFile } from '../src/lib/file-reader.js';

beforeAll(() => { readFilesApart(true); });
afterAll(() => { readFilesApart(false); });

const pdf = (text: string): Promise<Buffer> => new Promise((done) => {
  const doc = new PDFDocument();
  const parts: Buffer[] = [];
  doc.on('data', (part: Buffer) => parts.push(part));
  doc.on('end', () => done(Buffer.concat(parts)));
  doc.text(text);
  doc.end();
});

/** A page whose content is `megabytes` of spaces, packed. */
function unpacksTo(megabytes: number): Buffer {
  const content = deflateSync(Buffer.alloc(megabytes * 1_000_000, 0x20), { level: 1 });
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 9 9] /Contents 4 0 R >>'];
  const parts = [Buffer.from('%PDF-1.4\n')];
  const at: number[] = [];
  const add = (part: Buffer): void => { parts.push(part); };
  const size = (): number => parts.reduce((sum, part) => sum + part.length, 0);
  objects.forEach((body, i) => { at.push(size()); add(Buffer.from(`${i + 1} 0 obj\n${body}\nendobj\n`)); });
  at.push(size());
  add(Buffer.concat([Buffer.from(`4 0 obj\n<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`), content, Buffer.from('\nendstream\nendobj\n')]));
  const start = size();
  add(Buffer.from(`xref\n0 5\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`));
  return Buffer.concat(parts);
}

const LIMITS = { ms: 20_000, rssMb: 260, waitMs: 20_000 };

// Each test starts programs of its own.
describe('a file read apart', () => {
  it('gives its text', async () => {
    expect(await textOfFile(await pdf('The mill opened in 1911.'), 'application/pdf')).toContain('The mill opened in 1911.');
  }, 20_000);

  it('that unpacks to more than there is ends alone, and the next one is read', async () => {
    const [large, next] = await Promise.allSettled([textOfFile(unpacksTo(500), 'application/pdf', LIMITS), textOfFile(await pdf('It rose 5%.'), 'application/pdf')]);
    expect(large).toMatchObject({ status: 'rejected', reason: { reason: 'text_too_demanding' } });
    expect(next).toMatchObject({ status: 'fulfilled', value: expect.stringContaining('It rose 5%.') });
  }, 40_000);

  it('that takes too long ends', async () => {
    await expect(textOfFile(await pdf('x'), 'application/pdf', { ...LIMITS, ms: 20 })).rejects.toMatchObject({ reason: 'text_too_demanding' });
  }, 20_000);

  it('a picture that is too large is told so in its own words', async () => {
    const picture = textOfFile(Buffer.from('no picture'), 'image/png', { ...LIMITS, ms: 1 });
    await expect(picture).rejects.toMatchObject({ reason: 'text_too_demanding', message: 'This picture is too large to read. Send it with fewer pixels. Nothing was checked and nothing was charged.' });
  }, 20_000);

  it('the start says when the language file for pictures is missing', () => {
    const here = process.cwd();
    process.chdir(mkdtempSync(join(tmpdir(), 'no-language-')));
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      warnWithoutLanguageFile();
      expect(said).toHaveBeenCalledWith(expect.stringContaining('eng.traineddata is missing'));
    } finally {
      process.chdir(here);
      said.mockRestore();
    }
  });

  it('a damaged picture is told so, not to come back later', async () => {
    await expect(textOfFile(Buffer.from('no picture'), 'image/jpeg')).rejects.toThrow('This picture cannot be opened. It may be damaged. Nothing was checked and nothing was charged.');
  }, 20_000);

  it('says what was wrong with a file that is none', async () => {
    await expect(textOfFile(Buffer.from('nothing'), 'application/pdf')).rejects.toMatchObject({ name: 'Error', message: 'This file cannot be opened. It may be damaged or locked with a password. Nothing was checked and nothing was charged.' });
  }, 20_000);

  it('a file that gives no text is answered 400, with the sentence that fits', async () => {
    const drawing = await new Promise<Buffer>((done) => { const doc = new PDFDocument(); const parts: Buffer[] = []; doc.on('data', (part: Buffer) => parts.push(part)); doc.on('end', () => done(Buffer.concat(parts))); doc.rect(10, 10, 50, 50).stroke(); doc.end(); });
    vi.stubEnv('FAULTLINE_API_KEY', 'k');
    const app = buildServer();
    const send = (file: Buffer) => { const form = new FormData(); form.append('file', new Blob([file], { type: 'application/pdf' }), 'a.pdf'); return new Response(form); };
    for (const [file, words] of [[drawing, 'PDF contains no extractable text.'], [Buffer.from('nothing'), 'This file cannot be opened.']] as const) {
      const request = send(file);
      const answer = await app.inject({ method: 'POST', url: '/scan/upload', headers: { 'x-api-key': 'k', 'content-type': request.headers.get('content-type')! }, payload: Buffer.from(await request.arrayBuffer()) });
      expect([answer.statusCode, answer.json().error]).toEqual([400, expect.stringContaining(words)]);
    }
    await app.close();
    vi.unstubAllEnvs();
  }, 40_000);
});
