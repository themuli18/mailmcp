// Child process that decodes images and renders PDF pages. The native canvas library can abort
// the process on malformed files, so this work never runs inside the server itself.
// stdin: one JSON line ({ op: 'image' } or { op: 'pdf', pages }), then the file's bytes.
// stdout: JSON { images: [{ data, page? }], total? } or { error }.
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { PDFParse } from 'pdf-parse';
import { parsePages } from './extract.js';

const MAX_EDGE = 1568;

async function toJpeg(buf: Uint8Array): Promise<string> {
  const img = await loadImage(buf);
  const scale = Math.min(1, MAX_EDGE / Math.max(img.width, img.height));
  const canvas = createCanvas(Math.max(1, Math.round(img.width * scale)), Math.max(1, Math.round(img.height * scale)));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toBuffer('image/jpeg', 82).toString('base64');
}

async function main(): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const all = Buffer.concat(chunks);
  const nl = all.indexOf(10);
  const req = JSON.parse(all.subarray(0, nl).toString('utf8')) as { op: 'image' } | { op: 'pdf'; pages: string };
  const data = all.subarray(nl + 1);
  if (req.op === 'image') return { images: [{ data: await toJpeg(data) }] };
  const parser = new PDFParse({ data: new Uint8Array(data) });
  try {
    const total = (await parser.getInfo()).total;
    const shots = await parser.getScreenshot({ partial: parsePages(req.pages, total), desiredWidth: 1400, imageDataUrl: false });
    const images: { data: string; page: number }[] = [];
    for (const s of shots.pages) images.push({ data: await toJpeg(s.data), page: s.pageNumber });
    return { images, total };
  } finally {
    await parser.destroy();
  }
}

main()
  .catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }))
  .then((out) => process.stdout.write(JSON.stringify(out), () => process.exit(0)));
