import { randomToken, sha256 } from './crypto.js';
import { getPending, putPending, type Db } from './db.js';

export const DOWNLOAD_TTL_MS = 15 * 60 * 1000;
const KIND = 'download';

export type DownloadTarget = { account: string; filename: string; mimeType: string } & (
  | { source: 'gmail'; messageId: string; partId: string }
  | { source: 'drive'; fileId: string; exportMimeType?: string }
);

// Short-lived download links. Anyone holding the link can fetch the file until it expires,
// so only the token's hash is stored and the token carries 256 bits of randomness.
export class DownloadLinks {
  constructor(
    private readonly db: Db,
    private readonly publicUrl: string,
  ) {}

  create(target: DownloadTarget): { downloadUrl: string; expiresAt: string } {
    const token = randomToken(32);
    putPending(this.db, sha256(token), KIND, target, DOWNLOAD_TTL_MS);
    const name = encodeURIComponent(target.filename.replace(/[/\\]/g, '_'));
    return { downloadUrl: `${this.publicUrl}/dl/${token}/${name}`, expiresAt: new Date(Date.now() + DOWNLOAD_TTL_MS).toISOString() };
  }

  get(token: string): DownloadTarget | undefined {
    return getPending<DownloadTarget>(this.db, sha256(token), KIND);
  }
}
