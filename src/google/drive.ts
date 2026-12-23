import type { Readable } from 'node:stream';
import { google, type Auth, type drive_v3 } from 'googleapis';
import { compact } from '../util.js';
import { extractText, sliceText, type ExtractedContent, type ExtractOptions } from './extract.js';
import { sheetsToText, xlsxToSheets } from './office.js';

const drv = (auth: Auth.OAuth2Client) => google.drive({ version: 'v3', auth });

const FILE_FIELDS =
  'id,name,mimeType,modifiedTime,size,webViewLink,owners(emailAddress),parents,driveId,description,shortcutDetails(targetId,targetMimeType)';
const MAX_READ_BYTES = 50 * 1024 * 1024;
const NATIVE = 'application/vnd.google-apps.';
const FOLDER = `${NATIVE}folder`;
const SHORTCUT = `${NATIVE}shortcut`;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// Native Google formats and what drive_read_file exports them as.
const EXPORTS: Record<string, string> = {
  [`${NATIVE}document`]: 'text/markdown',
  [`${NATIVE}spreadsheet`]: XLSX,
  [`${NATIVE}presentation`]: 'text/plain',
  [`${NATIVE}drawing`]: 'image/png',
};

// Formats a download can ask for, by file extension.
export const EXPORT_FORMATS: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: XLSX,
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv',
  txt: 'text/plain',
  md: 'text/markdown',
  html: 'text/html',
  png: 'image/png',
  svg: 'image/svg+xml',
};

// What a native file is downloaded as when no format is given.
const DEFAULT_DOWNLOAD: Record<string, string> = {
  [`${NATIVE}document`]: 'docx',
  [`${NATIVE}spreadsheet`]: 'xlsx',
  [`${NATIVE}presentation`]: 'pptx',
  [`${NATIVE}drawing`]: 'png',
};

// Accept a bare id or any Drive/Docs URL.
export function parseFileId(ref: string): string {
  const s = ref.trim();
  if (!/^https?:\/\//i.test(s)) return s;
  const m = /\/(?:d|folders)\/([A-Za-z0-9_-]{10,})/.exec(s) ?? /[?&]id=([A-Za-z0-9_-]{10,})/.exec(s);
  if (!m) throw new Error(`Cannot find a file id in "${ref}".`);
  return m[1]!;
}

export function summarizeFile(f: drive_v3.Schema$File) {
  return compact({
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    modifiedTime: f.modifiedTime,
    size: f.size ? Number(f.size) : undefined,
    owner: f.owners?.[0]?.emailAddress,
    sharedDrive: f.driveId ?? undefined,
    parentId: f.parents?.[0],
    shortcutTo: f.shortcutDetails?.targetId ?? undefined,
    webViewLink: f.webViewLink,
  });
}

export function escapeQuery(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export interface SearchInput {
  query?: string;
  rawQuery?: string;
  mimeType?: string;
  folderId?: string;
  maxResults: number;
  pageToken?: string;
  orderBy?: string;
}

export function buildDriveQuery(input: Pick<SearchInput, 'query' | 'rawQuery' | 'mimeType' | 'folderId'>): string {
  const clauses = ['trashed = false'];
  if (input.folderId) clauses.push(`'${escapeQuery(parseFileId(input.folderId))}' in parents`);
  if (input.query) clauses.push(`(name contains '${escapeQuery(input.query)}' or fullText contains '${escapeQuery(input.query)}')`);
  if (input.mimeType) clauses.push(`mimeType = '${escapeQuery(input.mimeType)}'`);
  if (input.rawQuery) clauses.push(`(${input.rawQuery})`);
  return clauses.join(' and ');
}

export async function searchFiles(auth: Auth.OAuth2Client, input: SearchInput) {
  const q = buildDriveQuery(input);
  const res = await drv(auth).files.list({
    q,
    pageSize: input.maxResults,
    pageToken: input.pageToken,
    // fullText search does not support custom ordering.
    orderBy: input.query ? undefined : (input.orderBy ?? 'modifiedTime desc'),
    fields: `nextPageToken, files(${FILE_FIELDS})`,
    corpora: 'allDrives',
    includeItemsFromAllDrives: true,
    supportsAllDrives: true,
  });
  return { files: (res.data.files ?? []).map(summarizeFile), nextPageToken: res.data.nextPageToken ?? undefined };
}

// Fetch metadata, following a shortcut to the file it points at.
async function resolveFile(api: drive_v3.Drive, ref: string): Promise<drive_v3.Schema$File> {
  const get = async (fileId: string) => (await api.files.get({ fileId, fields: FILE_FIELDS, supportsAllDrives: true })).data;
  const file = await get(parseFileId(ref));
  const target = file.mimeType === SHORTCUT ? file.shortcutDetails?.targetId : undefined;
  return target ? get(target) : file;
}

// Folder names from the top down to the file's parent, as far as the account can see them.
async function folderPath(api: drive_v3.Drive, file: drive_v3.Schema$File): Promise<string | undefined> {
  const names: string[] = [];
  let parent = file.parents?.[0];
  for (let depth = 0; parent && depth < 15; depth++) {
    try {
      const res = await api.files.get({ fileId: parent, fields: 'name,parents', supportsAllDrives: true });
      names.unshift(res.data.name ?? parent);
      parent = res.data.parents?.[0];
    } catch {
      break;
    }
  }
  return names.length ? names.join('/') : undefined;
}

export async function getMetadata(auth: Auth.OAuth2Client, fileRef: string) {
  const api = drv(auth);
  const file = await resolveFile(api, fileRef);
  const mimeType = file.mimeType ?? '';
  return compact({
    ...summarizeFile(file),
    path: await folderPath(api, file),
    description: file.description,
    downloadFormats: mimeType.startsWith(NATIVE) && DEFAULT_DOWNLOAD[mimeType] ? exportFormatsFor(mimeType) : undefined,
  });
}

function exportFormatsFor(mimeType: string): string[] {
  if (mimeType === `${NATIVE}document`) return ['docx', 'pdf', 'md', 'txt', 'html'];
  if (mimeType === `${NATIVE}spreadsheet`) return ['xlsx', 'pdf', 'csv'];
  if (mimeType === `${NATIVE}presentation`) return ['pptx', 'pdf', 'txt'];
  if (mimeType === `${NATIVE}drawing`) return ['png', 'pdf', 'svg'];
  return [];
}

async function exportBytes(api: drive_v3.Drive, fileId: string, mimeType: string): Promise<Buffer> {
  try {
    const res = await api.files.export({ fileId, mimeType }, { responseType: 'arraybuffer' });
    return Buffer.from(res.data as ArrayBuffer);
  } catch (err) {
    // Google refuses exports above 10 MB.
    if (/exportSizeLimitExceeded|too large to be exported/i.test(JSON.stringify((err as { response?: { data?: unknown } })?.response?.data ?? '') + String(err))) {
      throw new Error('This file is too large for Google to export (10 MB limit). Use drive_download_file for a link, or open it in Drive.');
    }
    throw err;
  }
}

export async function readFile(
  auth: Auth.OAuth2Client,
  fileRef: string,
  opts: ExtractOptions,
): Promise<{ file: ReturnType<typeof summarizeFile>; content: ExtractedContent }> {
  const api = drv(auth);
  const meta = await resolveFile(api, fileRef);
  const fileId = meta.id!;
  const file = summarizeFile(meta);
  const mimeType = meta.mimeType ?? '';
  const name = meta.name ?? fileId;
  const offset = opts.offset ?? 0;

  if (mimeType === FOLDER) return { file, content: { kind: 'unsupported', note: 'This is a folder. List it with drive_list_folder.' } };

  if (mimeType.startsWith(NATIVE)) {
    const target = EXPORTS[mimeType];
    if (!target) return { file, content: { kind: 'unsupported', note: `Cannot export ${mimeType}.` } };
    // Page images of a Doc, Slides deck or Drawing come from its PDF export.
    if (opts.pages && target !== XLSX) {
      return { file, content: await extractText(await exportBytes(api, fileId, 'application/pdf'), 'application/pdf', `${name}.pdf`, opts) };
    }
    const buf = await exportBytes(api, fileId, target);
    if (target === XLSX) {
      const sheets = xlsxToSheets(buf);
      const info = { sheets: sheets.map((s) => ({ name: s.name, rows: s.rows.length, ...(s.hidden ? { hidden: true } : {}) })) };
      return { file, content: sliceText(sheetsToText(sheets, opts.sheet), offset, opts.maxChars, info) };
    }
    if (target.startsWith('image/')) return { file, content: await extractText(buf, target, name, opts) };
    return { file, content: sliceText(buf.toString('utf8'), offset, opts.maxChars) };
  }

  if (Number(meta.size ?? 0) > MAX_READ_BYTES) {
    return { file, content: { kind: 'unsupported', note: `File too large to read (${meta.size} bytes).` } };
  }
  const res = await api.files.get({ fileId, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' });
  return { file, content: await extractText(Buffer.from(res.data as ArrayBuffer), mimeType, name, opts) };
}

export interface DownloadInfo {
  fileId: string;
  filename: string;
  mimeType: string;
  size?: number;
  exportMimeType?: string;
}

// Work out what a download of this file will be: the file itself, or an export of a native Google file.
export async function prepareDownload(auth: Auth.OAuth2Client, fileRef: string, format?: string): Promise<DownloadInfo> {
  const meta = await resolveFile(drv(auth), fileRef);
  const mimeType = meta.mimeType ?? 'application/octet-stream';
  const name = meta.name ?? meta.id!;
  if (mimeType === FOLDER) throw new Error('This is a folder; folders cannot be downloaded. List it with drive_list_folder.');
  if (!mimeType.startsWith(NATIVE)) {
    if (format) throw new Error(`"${name}" is a regular file and is downloaded as it is; leave format out.`);
    return { fileId: meta.id!, filename: name, mimeType, size: meta.size ? Number(meta.size) : undefined };
  }
  const allowed = exportFormatsFor(mimeType);
  const ext = (format ?? DEFAULT_DOWNLOAD[mimeType] ?? '').toLowerCase().replace(/^\./, '');
  if (!ext || !allowed.includes(ext)) {
    throw new Error(allowed.length ? `Cannot download ${mimeType} as "${format}". Formats: ${allowed.join(', ')}` : `Cannot download ${mimeType}.`);
  }
  const exportMimeType = EXPORT_FORMATS[ext]!;
  const filename = name.toLowerCase().endsWith(`.${ext}`) ? name : `${name}.${ext}`;
  return { fileId: meta.id!, filename, mimeType: exportMimeType, exportMimeType };
}

export async function openDownload(auth: Auth.OAuth2Client, fileId: string, exportMimeType?: string): Promise<Readable> {
  const api = drv(auth);
  const res = exportMimeType
    ? await api.files.export({ fileId, mimeType: exportMimeType }, { responseType: 'stream' })
    : await api.files.get({ fileId, alt: 'media', supportsAllDrives: true }, { responseType: 'stream' });
  return res.data as Readable;
}
