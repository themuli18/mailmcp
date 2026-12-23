import { strFromU8, unzipSync } from 'fflate';

// Office Open XML (docx/xlsx/pptx) and zip handling. These formats are zip archives of XML.

const MAX_ENTRY_BYTES = 60 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;

type Entries = Record<string, Uint8Array>;

// Unzip only the wanted entries, refusing archives that inflate beyond the limits (zip bombs).
function unzip(buf: Buffer, want: (name: string) => boolean): Entries {
  let total = 0;
  return unzipSync(new Uint8Array(buf), {
    filter: (f) => {
      if (!want(f.name)) return false;
      total += f.originalSize;
      if (f.originalSize > MAX_ENTRY_BYTES || total > MAX_TOTAL_BYTES) throw new Error('Archive is too large to read.');
      return true;
    },
  });
}

const text = (entries: Entries, name: string): string => (entries[name] ? strFromU8(entries[name]!) : '');

export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_m, e: string) => {
    const k = e.toLowerCase();
    if (k === 'amp') return '&';
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    const code = k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : '';
  });
}

const attr = (tag: string, name: string): string | undefined => {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag);
  return m ? decodeXml(m[1]!) : undefined;
};

// Relationship id → target path, resolved against the part's directory.
function rels(xml: string, baseDir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of xml.matchAll(/<Relationship\b([^>]*)>/g)) {
    const id = attr(m[1]!, 'Id');
    const target = attr(m[1]!, 'Target');
    if (!id || !target) continue;
    const parts = (target.startsWith('/') ? target.slice(1) : `${baseDir}/${target}`).split('/');
    const path: string[] = [];
    for (const p of parts) {
      if (p === '..') path.pop();
      else if (p && p !== '.') path.push(p);
    }
    out.set(id, path.join('/'));
  }
  return out;
}

// ── Word ──────────────────────────────────────────────────────────────

export function docxToText(buf: Buffer): string {
  const xml = text(unzip(buf, (n) => n === 'word/document.xml'), 'word/document.xml');
  if (!xml) throw new Error('Not a Word document (word/document.xml missing).');
  const out: string[] = [];
  let para = '';
  let prefix = '';
  let inText = false;
  let tableDepth = 0;
  const token = /<(\/?)w:(tbl|tab|tr|tc|t|p|br|cr)\b[^>]*?(\/?)>|<[^>]+>|([^<]+)/g;
  for (const m of xml.matchAll(token)) {
    if (m[4] !== undefined) {
      if (inText) para += decodeXml(m[4]);
      continue;
    }
    const name = m[2];
    if (!name) {
      const style = /^<w:pStyle\b[^>]*w:val="(Title|Heading(\d))"/.exec(m[0]);
      if (style) prefix = '#'.repeat(style[2] ? Math.min(Number(style[2]), 6) : 1) + ' ';
      continue;
    }
    const closing = m[1] === '/';
    const selfClosing = m[3] === '/';
    if (name === 't') inText = !closing && !selfClosing;
    else if (name === 'tab') para += '\t';
    else if (name === 'br' || name === 'cr') para += '\n';
    else if (name === 'p' && (closing || selfClosing)) {
      if (tableDepth > 0) out.push(para, ' ');
      else out.push(para ? prefix + para : '', '\n');
      para = '';
      prefix = '';
    } else if (name === 'tc' && closing) out.push('| ');
    else if (name === 'tr' && closing) out.push('\n');
    else if (name === 'tbl') {
      tableDepth += closing ? -1 : 1;
      if (closing) out.push('\n');
    }
  }
  return out
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ── PowerPoint ────────────────────────────────────────────────────────

function drawingText(xml: string): string {
  const lines: string[] = [];
  for (const p of xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
    let line = '';
    for (const t of p[1]!.matchAll(/<a:t\b[^>]*>([^<]*)<\/a:t>|<a:br\b[^>]*\/>/g)) line += t[1] !== undefined ? decodeXml(t[1]) : '\n';
    if (line.trim()) lines.push(line);
  }
  return lines.join('\n');
}

export function pptxToText(buf: Buffer): string {
  const entries = unzip(buf, (n) => /^ppt\/(presentation\.xml|_rels\/presentation\.xml\.rels|slides\/|notesSlides\/)/.test(n));
  const byNumber = (a: string, b: string) => Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0) - Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0);
  let slides = Object.keys(entries).filter((n) => /^ppt\/slides\/[^/]+\.xml$/.test(n)).sort(byNumber);
  if (slides.length === 0) throw new Error('Not a PowerPoint file (no slides found).');
  // Presentation order, when it can be read; file numbering otherwise.
  const presRels = rels(text(entries, 'ppt/_rels/presentation.xml.rels'), 'ppt');
  const ordered = [...text(entries, 'ppt/presentation.xml').matchAll(/<p:sldId\b([^>]*)>/g)]
    .map((m) => presRels.get(attr(m[1]!, 'r:id') ?? ''))
    .filter((p): p is string => !!p && !!entries[p]);
  if (ordered.length === slides.length) slides = ordered;

  return slides
    .map((path, i) => {
      const body = drawingText(text(entries, path));
      const file = path.split('/').pop()!;
      const notesPath = [...rels(text(entries, `ppt/slides/_rels/${file}.rels`), 'ppt/slides').values()].find((t) => t.includes('notesSlides/'));
      const notes = notesPath ? drawingText(text(entries, notesPath)).replace(/^\d+$/gm, '').trim() : '';
      return `## Slide ${i + 1}\n${body}${notes ? `\n\nNotes:\n${notes}` : ''}`;
    })
    .join('\n\n');
}

// ── Excel ─────────────────────────────────────────────────────────────

export interface Sheet {
  name: string;
  hidden: boolean;
  rows: string[][];
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

export function isDateFormat(id: number, code: string | undefined): boolean {
  if (BUILTIN_DATE_FORMATS.has(id)) return true;
  if (!code) return false;
  const bare = code.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '');
  return /[dmyhs]/i.test(bare) && !/general/i.test(bare);
}

// Excel serial day number → ISO date / time text.
export function serialToIso(serial: number, date1904 = false): string {
  const ms = Math.round((serial + (date1904 ? 1462 : 0)) * 86400_000) - 25569 * 86400_000;
  const iso = new Date(ms).toISOString();
  if (serial >= 0 && serial < 1) return iso.slice(11, 19);
  return Number.isInteger(serial) ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}

function columnIndex(ref: string): number {
  let n = 0;
  for (const ch of ref) {
    const c = ch.charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}

const richText = (xml: string): string =>
  [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*>([^<]*)<\/t>/g)].map((m) => decodeXml(m[1]!)).join('');

export function xlsxToSheets(buf: Buffer): Sheet[] {
  const entries = unzip(buf, (n) => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/.test(n));
  const workbook = text(entries, 'xl/workbook.xml');
  if (!workbook) throw new Error('Not an Excel workbook (xl/workbook.xml missing).');
  const date1904 = /<workbookPr\b[^>]*date1904="(1|true)"/.test(workbook);
  const shared = [...text(entries, 'xl/sharedStrings.xml').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => richText(m[1]!));

  // Which cell styles are dates.
  const styles = text(entries, 'xl/styles.xml');
  const formats = new Map<number, string>();
  for (const m of styles.matchAll(/<numFmt\b([^>]*)>/g)) formats.set(Number(attr(m[1]!, 'numFmtId')), attr(m[1]!, 'formatCode') ?? '');
  const dateStyle = [...(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? '').matchAll(/<xf\b([^>]*)>/g)].map((m) => {
    const id = Number(attr(m[1]!, 'numFmtId') ?? 0);
    return isDateFormat(id, formats.get(id));
  });

  const targets = rels(text(entries, 'xl/_rels/workbook.xml.rels'), 'xl');
  const sheets: Sheet[] = [];
  for (const m of workbook.matchAll(/<sheet\b([^>]*)>/g)) {
    const xml = text(entries, targets.get(attr(m[1]!, 'r:id') ?? '') ?? '');
    const rows: string[][] = [];
    for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const row: string[] = [];
      let next = 0;
      for (const c of r[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = attr(c[1]!, 'r');
        const col = ref ? columnIndex(ref) : next;
        next = col + 1;
        const body = c[2] ?? '';
        const type = attr(c[1]!, 't');
        const raw = /<v\b[^>]*>([^<]*)<\/v>/.exec(body)?.[1];
        let value = '';
        if (type === 'inlineStr') value = richText(body);
        else if (raw === undefined) value = '';
        else if (type === 's') value = shared[Number(raw)] ?? '';
        else if (type === 'b') value = raw === '1' ? 'TRUE' : 'FALSE';
        else if (type === 'str' || type === 'e') value = decodeXml(raw);
        else if (dateStyle[Number(attr(c[1]!, 's') ?? -1)] && raw !== '' && Number.isFinite(Number(raw))) value = serialToIso(Number(raw), date1904);
        else value = raw;
        if (value !== '') {
          while (row.length < col) row.push('');
          row[col] = value;
        }
      }
      rows.push(row);
    }
    while (rows.length && rows[rows.length - 1]!.length === 0) rows.pop();
    sheets.push({ name: attr(m[1]!, 'name') ?? `Sheet${sheets.length + 1}`, hidden: !!attr(m[1]!, 'state') && attr(m[1]!, 'state') !== 'visible', rows });
  }
  return sheets;
}

const csvCell = (v: string): string => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function toCsv(rows: string[][]): string {
  return rows.map((r) => r.map(csvCell).join(',')).join('\n');
}

// Pick one sheet by name or 1-based position; without a selector, every visible sheet.
export function sheetsToText(sheets: Sheet[], selector?: string): string {
  if (selector) {
    const wanted = selector.trim().toLowerCase();
    const sheet = sheets.find((s) => s.name.toLowerCase() === wanted) ?? (/^\d+$/.test(wanted) ? sheets[Number(wanted) - 1] : undefined);
    if (!sheet) throw new Error(`No sheet "${selector}". Sheets: ${sheets.map((s) => s.name).join(', ')}`);
    return toCsv(sheet.rows);
  }
  const visible = sheets.filter((s) => !s.hidden);
  if (visible.length === 1) return toCsv(visible[0]!.rows);
  return visible.map((s) => `## Sheet: ${s.name}\n${toCsv(s.rows)}`).join('\n\n');
}

// ── Zip ───────────────────────────────────────────────────────────────

export function zipListing(buf: Buffer): string {
  const lines: string[] = [];
  unzipSync(new Uint8Array(buf), {
    filter: (f) => {
      if (!f.name.endsWith('/')) lines.push(`${f.name}\t${f.originalSize} bytes`);
      return false;
    },
  });
  return lines.join('\n');
}
