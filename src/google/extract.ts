import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PDFParse } from 'pdf-parse';
import { htmlToText, truncate } from './mime.js';
import { docxToText, pptxToText, sheetsToText, xlsxToSheets, zipListing } from './office.js';

export interface ImageContent {
  data: string;
  mimeType: string;
  label?: string;
}

export type ExtractedContent =
  | { kind: 'text'; text: string; truncated: boolean; totalChars: number; info?: Record<string, unknown> }
  | { kind: 'images'; images: ImageContent[]; info?: Record<string, unknown> }
  | { kind: 'unsupported'; note: string };

export interface ExtractOptions {
  maxChars: number;
  offset?: number;
  // PDF pages to render as images, e.g. "1-3,7".
  pages?: string;
  // Spreadsheet sheet name or 1-based position.
  sheet?: string;
}

const MAX_IMAGE_INPUT_BYTES = 40 * 1024 * 1024;
// Images are passed through untouched below these limits, re-encoded as JPEG above them.
const MAX_IMAGE_BYTES = 1024 * 1024;
const MAX_PAGES_PER_CALL = 10;
const SCANNED_PDF_PAGES = 3;

const TEXT_TYPES = /^(text\/|message\/rfc822|application\/(json|xml|csv|x-yaml|yaml|javascript|x-sh|sql|ld\+json))/i;
const TEXT_EXT = /\.(txt|md|csv|tsv|json|xml|ya?ml|log|ics|vcf|eml|ini|toml|sql|js|ts|py|sh)$/i;
const PASSTHROUGH_IMAGE = /^image\/(png|jpeg|gif|webp)$/;

const OFFICE: Record<string, 'docx' | 'xlsx' | 'pptx'> = {
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.ms-excel.sheet.macroenabled.12': 'xlsx',
  'application/vnd.ms-word.document.macroenabled.12': 'docx',
};

function officeKind(mimeType: string, filename: string): 'docx' | 'xlsx' | 'pptx' | undefined {
  const byName = /\.(docx|docm|xlsx|xlsm|pptx|pptm)$/i.exec(filename)?.[1]?.toLowerCase();
  if (byName) return (byName.slice(0, 3) + 'x') as 'docx' | 'xlsx' | 'pptx';
  return OFFICE[mimeType.toLowerCase()];
}

export function sliceText(full: string, offset: number, maxChars: number, info?: Record<string, unknown>): ExtractedContent {
  const t = truncate(full.slice(offset), maxChars);
  return {
    kind: 'text',
    text: t.text,
    truncated: t.truncated,
    totalChars: full.length,
    info: { ...info, ...(t.truncated ? { nextOffset: offset + maxChars } : {}) },
  };
}

// "1-3,7" → [1, 2, 3, 7], limited to pages that exist and to MAX_PAGES_PER_CALL.
export function parsePages(spec: string, total: number): number[] {
  const out: number[] = [];
  for (const part of spec.split(',')) {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
    if (!m) throw new Error(`Invalid pages "${spec}". Use e.g. "1-3" or "2,5".`);
    const from = Number(m[1]);
    const to = Math.min(Number(m[2] ?? m[1]), total);
    for (let p = Math.max(from, 1); p <= to && out.length < MAX_PAGES_PER_CALL; p++) if (!out.includes(p)) out.push(p);
  }
  if (out.length === 0) throw new Error(`No such pages "${spec}": the document has ${total} page(s).`);
  return out;
}

// Decoding refuses anything that does not start like an image.
export function looksLikeImage(buf: Buffer | Uint8Array): boolean {
  if (buf.length < 32) return false;
  const b = Buffer.from(buf.buffer, buf.byteOffset, 16);
  const ascii = b.toString('latin1');
  return (
    ascii.startsWith('\x89PNG\r\n\x1a\n') ||
    (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ||
    ascii.startsWith('GIF8') ||
    (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') ||
    ascii.startsWith('BM') ||
    (ascii.slice(4, 8) === 'ftyp' && /^(avif|avis)/.test(ascii.slice(8, 12)))
  );
}

interface RenderResult {
  images: { data: string; page?: number }[];
  total?: number;
}

const RENDER_TIMEOUT_MS = 90_000;

// Decode an image or render PDF pages in a child process (see render-child.ts): the native
// canvas library can crash on malformed files, and that must not take the server with it.
function render(request: { op: 'image' } | { op: 'pdf'; pages: string }, data: Buffer): Promise<RenderResult> {
  const compiled = fileURLToPath(new URL('./render-child.js', import.meta.url));
  // Compiled in production; run from source under tsx and vitest.
  const args = existsSync(compiled) ? [compiled] : ['--import', 'tsx', fileURLToPath(new URL('./render-child.ts', import.meta.url))];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--max-old-space-size=1024', ...args], { stdio: ['pipe', 'pipe', 'ignore'] });
    const out: Buffer[] = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), RENDER_TIMEOUT_MS);
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.on('error', reject);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      try {
        const result = JSON.parse(Buffer.concat(out).toString('utf8')) as RenderResult & { error?: string };
        if (result.error) reject(new Error(result.error));
        else resolve(result);
      } catch {
        reject(new Error(`The file could not be rendered (${signal ?? `exit ${code}`}); it may be damaged.`));
      }
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(Buffer.concat([Buffer.from(JSON.stringify(request) + '\n'), data]));
  });
}

async function imageContent(buf: Buffer, mimeType: string): Promise<ExtractedContent> {
  if (buf.length > MAX_IMAGE_INPUT_BYTES) return { kind: 'unsupported', note: `Image too large to show (${buf.length} bytes).` };
  const type = mimeType.toLowerCase().replace('image/jpg', 'image/jpeg');
  if (PASSTHROUGH_IMAGE.test(type) && buf.length <= MAX_IMAGE_BYTES && looksLikeImage(buf)) return { kind: 'images', images: [{ data: buf.toString('base64'), mimeType: type }] };
  try {
    if (!looksLikeImage(buf)) throw new Error('not an image');
    const r = await render({ op: 'image' }, buf);
    return { kind: 'images', images: [{ data: r.images[0]!.data, mimeType: 'image/jpeg' }], info: { resized: true } };
  } catch {
    return { kind: 'unsupported', note: `Cannot decode image of type ${mimeType}.` };
  }
}

export async function pdfToText(buf: Buffer): Promise<string> {
  const parser = new PDFParse({ data: new Uint8Array(buf) });
  try {
    return (await parser.getText()).text.trim();
  } finally {
    await parser.destroy();
  }
}

async function pdfPages(buf: Buffer, pages: string, note?: string): Promise<ExtractedContent> {
  const r = await render({ op: 'pdf', pages }, buf);
  return {
    kind: 'images',
    images: r.images.map((i) => ({ data: i.data, mimeType: 'image/jpeg', label: `Page ${i.page} of ${r.total}` })),
    info: { pageCount: r.total, pages: r.images.map((i) => i.page), ...(note ? { note } : {}) },
  };
}

async function pdfContent(buf: Buffer, opts: ExtractOptions): Promise<ExtractedContent> {
  if (opts.pages) return pdfPages(buf, opts.pages);
  const parser = new PDFParse({ data: new Uint8Array(buf) });
  let text: string;
  let total: number;
  try {
    const result = await parser.getText({ pageJoiner: '\n-- page page_number of total_number --' });
    text = result.text.trim();
    total = result.total;
  } finally {
    await parser.destroy();
  }
  // Only page markers left: a scanned document. Show the first pages instead.
  if (!text.replace(/^-- page \d+ of \d+ --$/gm, '').trim()) {
    return pdfPages(buf, `1-${SCANNED_PDF_PAGES}`, 'PDF has no text layer (scanned). Pages are shown as images; pass `pages` (e.g. "4-6") for more.');
  }
  return sliceText(text, opts.offset ?? 0, opts.maxChars, { pageCount: total });
}

export async function extractText(buf: Buffer, mimeType: string, filename: string, opts: ExtractOptions): Promise<ExtractedContent> {
  const offset = opts.offset ?? 0;
  if (/^text\/html/i.test(mimeType)) return sliceText(htmlToText(buf.toString('utf8')), offset, opts.maxChars);
  if (TEXT_TYPES.test(mimeType) || TEXT_EXT.test(filename)) return sliceText(buf.toString('utf8'), offset, opts.maxChars);
  if (mimeType === 'application/pdf' || /\.pdf$/i.test(filename)) return pdfContent(buf, opts);

  const office = officeKind(mimeType, filename);
  if (office === 'docx') return sliceText(docxToText(buf), offset, opts.maxChars);
  if (office === 'pptx') return sliceText(pptxToText(buf), offset, opts.maxChars);
  if (office === 'xlsx') {
    const sheets = xlsxToSheets(buf);
    return sliceText(sheetsToText(sheets, opts.sheet), offset, opts.maxChars, {
      sheets: sheets.map((s) => ({ name: s.name, rows: s.rows.length, ...(s.hidden ? { hidden: true } : {}) })),
    });
  }
  if (/^image\//i.test(mimeType) || /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(filename)) return imageContent(buf, mimeType);
  if (/^application\/(zip|x-zip-compressed)$/i.test(mimeType) || /\.zip$/i.test(filename)) {
    return sliceText(zipListing(buf), offset, opts.maxChars, { note: 'Zip archive: file listing only.' });
  }
  return { kind: 'unsupported', note: `Cannot extract text from ${mimeType} (${filename}).` };
}
