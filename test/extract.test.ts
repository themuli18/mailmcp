import { describe, expect, it } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { strToU8, zipSync } from 'fflate';
import { openDb } from '../src/db.js';
import { DownloadLinks } from '../src/downloads.js';
import { buildDriveQuery, parseFileId } from '../src/google/drive.js';
import { extractText, parsePages } from '../src/google/extract.js';
import { docxToText, isDateFormat, pptxToText, serialToIso, sheetsToText, xlsxToSheets } from '../src/google/office.js';

const zip = (files: Record<string, string>) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));

const docx = zip({
  'word/document.xml': `<w:document><w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Offer</w:t></w:r></w:p>
    <w:p><w:r><w:t xml:space="preserve">Price &amp; terms </w:t></w:r><w:r><w:tab/><w:t>net</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Qty</w:t></w:r></w:p></w:tc></w:tr>
    <w:tr><w:tc><w:p><w:r><w:t>Lock</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>12</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
  </w:body></w:document>`,
});

const xlsx = zip({
  'xl/workbook.xml': `<workbook><sheets><sheet name="Costs" sheetId="1" r:id="rId1"/><sheet name="Secret" sheetId="2" state="hidden" r:id="rId2"/><sheet name="Notes" sheetId="3" r:id="rId3"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Target="/xl/worksheets/sheet3.xml"/></Relationships>`,
  'xl/sharedStrings.xml': `<sst><si><t>Date</t></si><si><t>Amount, EUR</t></si><si><r><t>Rich</t></r><r><t> text</t></r></si></sst>`,
  'xl/styles.xml': `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="4"/></cellXfs></styleSheet>`,
  'xl/worksheets/sheet1.xml': `<worksheet><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
    <row r="2"><c r="A2" s="1"><v>46377</v></c><c r="B2" s="2"><v>1234.5</v></c><c r="D2" t="b"><v>1</v></c></row>
    <row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3" s="0"/><c r="C3" t="inlineStr"><is><t>in "line"</t></is></c></row>
  </sheetData></worksheet>`,
  'xl/worksheets/sheet2.xml': `<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`,
  'xl/worksheets/sheet3.xml': `<worksheet><sheetData><row r="1"><c r="A1" t="str"><v>a &lt; b</v></c></row></sheetData></worksheet>`,
});

const pptx = zip({
  'ppt/presentation.xml': `<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>`,
  'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>`,
  'ppt/slides/slide1.xml': `<p:sld><a:p><a:r><a:t>Second</a:t></a:r></a:p></p:sld>`,
  'ppt/slides/slide2.xml': `<p:sld><a:p><a:r><a:t>First </a:t></a:r><a:r><a:t>title</a:t></a:r></a:p><a:p><a:r><a:t>Bullet</a:t></a:r></a:p></p:sld>`,
  'ppt/slides/_rels/slide2.xml.rels': `<Relationships><Relationship Id="rId1" Target="../notesSlides/notesSlide1.xml"/></Relationships>`,
  'ppt/notesSlides/notesSlide1.xml': `<p:notes><a:p><a:r><a:t>Say hello</a:t></a:r></a:p><a:p><a:r><a:t>1</a:t></a:r></a:p></p:notes>`,
});

// A one-page PDF; with no text it stands in for a scan.
function pdf(text?: string): Buffer {
  const stream = text ? `BT /F1 24 Tf 72 700 Td (${text}) Tj ET` : '0.2 0.4 0.8 rg 100 100 300 300 re f';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

const opts = { maxChars: 50000 };

describe('office documents', () => {
  it('reads Word text, headings and tables', () => {
    expect(docxToText(docx)).toBe('# Offer\nPrice & terms \tnet\nItem | Qty |\nLock | 12 |');
  });

  it('reads Excel sheets with shared strings, dates, gaps and quoting', () => {
    const sheets = xlsxToSheets(xlsx);
    expect(sheets.map((s) => [s.name, s.hidden])).toEqual([['Costs', false], ['Secret', true], ['Notes', false]]);
    expect(sheetsToText(sheets, 'costs')).toBe('Date,"Amount, EUR"\n2026-12-21,1234.5,,TRUE\nRich text,,"in ""line"""');
    expect(sheetsToText(sheets, '2')).toBe('1');
    expect(sheetsToText(sheets)).toBe('## Sheet: Costs\nDate,"Amount, EUR"\n2026-12-21,1234.5,,TRUE\nRich text,,"in ""line"""\n\n## Sheet: Notes\na < b');
    expect(() => sheetsToText(sheets, 'nope')).toThrow(/Sheets: Costs, Secret, Notes/);
  });

  it('tells date formats from number formats', () => {
    expect(isDateFormat(14, undefined)).toBe(true);
    expect(isDateFormat(164, 'dd/mm/yyyy')).toBe(true);
    expect(isDateFormat(165, '#,##0.00 "days"')).toBe(false);
    expect(isDateFormat(166, '[Red]0.00')).toBe(false);
    expect(serialToIso(45000.5)).toBe('2023-03-15 12:00:00');
    expect(serialToIso(0.25)).toBe('06:00:00');
  });

  it('reads PowerPoint slides in presentation order with notes', () => {
    expect(pptxToText(pptx)).toBe('## Slide 1\nFirst title\nBullet\n\nNotes:\nSay hello\n\n## Slide 2\nSecond');
  });

  it('routes by filename when the mime type is generic', async () => {
    const r = await extractText(xlsx, 'application/octet-stream', 'costs.xlsx', { ...opts, sheet: 'Notes' });
    expect(r).toMatchObject({ kind: 'text', text: 'a < b' });
    expect(r.kind === 'text' && r.info?.sheets).toHaveLength(3);
  });

  it('lists a zip and pages through text', async () => {
    const listing = await extractText(docx, 'application/zip', 'bundle.zip', opts);
    expect(listing).toMatchObject({ kind: 'text', text: expect.stringContaining('word/document.xml') });
    const page = await extractText(Buffer.from('x'.repeat(1200)), 'text/plain', 'a.txt', { maxChars: 500, offset: 500 });
    expect(page).toMatchObject({ kind: 'text', truncated: true, totalChars: 1200, info: { nextOffset: 1000 } });
  });
});

describe('PDF and images', () => {
  it('returns text for a text PDF', async () => {
    const r = await extractText(pdf('Invoice 2026-041'), 'application/pdf', 'invoice.pdf', opts);
    expect(r).toMatchObject({ kind: 'text', info: { pageCount: 1 } });
    expect(r.kind === 'text' && r.text).toContain('Invoice 2026-041');
  });

  it('renders a scanned PDF, and requested pages, as images', async () => {
    const scanned = await extractText(pdf(), 'application/octet-stream', 'scan.pdf', opts);
    expect(scanned).toMatchObject({ kind: 'images', info: { pageCount: 1, pages: [1] } });
    const asked = await extractText(pdf('Chart'), 'application/pdf', 'chart.pdf', { ...opts, pages: '1-4' });
    expect(asked.kind === 'images' && asked.images[0]).toMatchObject({ mimeType: 'image/jpeg', label: 'Page 1 of 1' });
    await expect(extractText(pdf('x'), 'application/pdf', 'x.pdf', { ...opts, pages: '5' })).rejects.toThrow(/1 page/);
  });

  it('parses page ranges', () => {
    expect(parsePages('2, 4-6,5', 5)).toEqual([2, 4, 5]);
    expect(parsePages('1-99', 30)).toHaveLength(10);
    expect(() => parsePages('a', 3)).toThrow(/Invalid pages/);
  });

  it('passes small images through and shrinks large ones', async () => {
    const small = createCanvas(20, 20).toBuffer('image/png');
    expect(await extractText(small, 'image/png', 'a.png', opts)).toMatchObject({ kind: 'images', images: [{ mimeType: 'image/png' }] });
    const big = createCanvas(4000, 1000);
    const r = await extractText(big.toBuffer('image/png'), 'image/bmp', 'big.bmp', opts);
    expect(r).toMatchObject({ kind: 'images', images: [{ mimeType: 'image/jpeg' }], info: { resized: true } });
    // Malformed data must be refused before it reaches the native decoder, which would abort the process.
    expect(await extractText(Buffer.from('nope'), 'image/png', 'bad.png', opts)).toMatchObject({ kind: 'unsupported' });
    // A damaged image crashes the decoder; that happens in a child process and is reported, not fatal.
    const damaged = Buffer.concat([big.toBuffer('image/jpeg').subarray(0, 300), Buffer.alloc(900, 7)]);
    expect(await extractText(damaged, 'image/bmp', 'cut.jpg', opts)).toMatchObject({ kind: 'unsupported' });
    expect(await extractText(Buffer.alloc(64, 1), 'image/heic', 'bad.heic', opts)).toMatchObject({ kind: 'unsupported' });
  });
});

describe('drive helpers', () => {
  it('takes ids from URLs', () => {
    expect(parseFileId('1AbCdEfGhIjKlMnOp')).toBe('1AbCdEfGhIjKlMnOp');
    expect(parseFileId('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOp_-x/edit#gid=0')).toBe('1AbCdEfGhIjKlMnOp_-x');
    expect(parseFileId('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp?usp=sharing')).toBe('1AbCdEfGhIjKlMnOp');
    expect(parseFileId('https://drive.google.com/open?id=1AbCdEfGhIjKlMnOp')).toBe('1AbCdEfGhIjKlMnOp');
    expect(() => parseFileId('https://example.com/x')).toThrow();
  });

  it('filters by folder', () => {
    expect(buildDriveQuery({ folderId: 'root' })).toBe("trashed = false and 'root' in parents");
  });
});

describe('download links', () => {
  it('resolves a link by token only and stores no token', () => {
    const db = openDb(':memory:');
    const links = new DownloadLinks(db, 'https://mail.example');
    const target = { account: 'a@example.com', source: 'drive' as const, fileId: 'f1', filename: 'Q4 / plan.pdf', mimeType: 'application/pdf' };
    const { downloadUrl, expiresAt } = links.create(target);
    const m = /^https:\/\/mail\.example\/dl\/([A-Za-z0-9_-]{40,})\/Q4%20_%20plan\.pdf$/.exec(downloadUrl);
    expect(m).not.toBeNull();
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    expect(links.get(m![1]!)).toEqual(target);
    expect(links.get('wrong')).toBeUndefined();
    const rows = db.prepare('SELECT id FROM pending').all() as { id: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).not.toBe(m![1]);
    db.prepare('UPDATE pending SET expires_at = 1').run();
    expect(links.get(m![1]!)).toBeUndefined();
  });
});
