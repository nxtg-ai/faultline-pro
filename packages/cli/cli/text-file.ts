import { extname } from 'node:path';

const hasZeroByte = (bytes: Uint8Array): boolean => bytes.subarray(0, 8000).includes(0);

/** Whether a file holds plain text: a PDF, a picture and any other file with a zero byte near its start do not. */
export function looksLikeText(bytes: Uint8Array): boolean {
  return String.fromCharCode(...bytes.subarray(0, 5)) !== '%PDF-' && !hasZeroByte(bytes);
}

/** Kinds of file that never hold plain text. */
const OTHER_KINDS = new Set(('.png .jpg .jpeg .gif .webp .bmp .ico .tif .tiff .heic .avif .psd .pdf .doc .docx .xls .xlsx .ppt .pptx .odt .ods .odp ' +
  '.zip .gz .tgz .bz2 .xz .7z .rar .tar .jar .mp3 .mp4 .m4a .wav .ogg .flac .mov .avi .mkv .webm .woff .woff2 .ttf .otf .eot .exe .dll .so .dylib ' +
  '.wasm .class .pyc .o .a .node .db .sqlite .sqlite3').split(' '));

/**
 * What a folder scan does with a file. `other`: a picture, a PDF and the like, left out and named. `unreadable`: it is
 * named like a text and is none (UTF-16 from Windows, a hidden zero byte): it was not checked, so no gate may pass on it.
 */
export function kindOf(file: string, bytes: Uint8Array): 'text' | 'other' | 'unreadable' {
  if (looksLikeText(bytes)) return 'text';
  return OTHER_KINDS.has(extname(file).toLowerCase()) ? 'other' : 'unreadable';
}
