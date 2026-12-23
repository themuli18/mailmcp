import express from 'express';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { McpOAuthProvider, SCOPE } from './auth/mcpProvider.js';
import { loadConfig } from './config.js';
import { openDb, purgeExpired } from './db.js';
import { DownloadLinks } from './downloads.js';
import { AccountStore } from './google/accounts.js';
import * as drive from './google/drive.js';
import * as gmail from './google/gmail.js';
import { createMcpServer } from './tools/index.js';
import { errorMessage } from './util.js';
import { webRoutes } from './web/routes.js';

const config = loadConfig();
const db = openDb(config.DB_PATH);
const accounts = new AccountStore(db, config);
const provider = new McpOAuthProvider(db, config.PUBLIC_URL);
const links = new DownloadLinks(db, config.PUBLIC_URL);
const mcpUrl = new URL('/mcp', config.PUBLIC_URL);

const app = express();
// Behind cloudflared: trust one proxy hop for client IPs (rate limiting).
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.get('/healthz', (_req, res) => {
  res.json({ ok: true, accounts: accounts.list().length });
});

app.use(
  mcpAuthRouter({
    provider,
    issuerUrl: new URL(config.PUBLIC_URL),
    resourceServerUrl: mcpUrl,
    scopesSupported: [SCOPE],
    resourceName: 'mailmcp',
  }),
);

app.use(webRoutes(config, db, accounts, provider));

// Download links handed out by gmail_download_attachment and drive_download_file.
// The token in the path is the only credential; it expires after 15 minutes.
app.get('/dl/:token{/:name}', async (req, res) => {
  const target = links.get(req.params.token);
  if (!target) {
    res.status(404).type('text/plain').send('This download link is unknown or has expired.');
    return;
  }
  try {
    const auth = accounts.auth(accounts.resolve(target.account));
    res.set({
      'Content-Type': target.mimeType || 'application/octet-stream',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(target.filename).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex',
    });
    if (target.source === 'gmail') {
      const att = await gmail.fetchAttachment(auth, target.messageId, { partId: target.partId });
      res.send(att.data);
      return;
    }
    const stream = await drive.openDownload(auth, target.fileId, target.exportMimeType);
    stream.on('error', (err) => {
      console.error('Download stream failed', errorMessage(err));
      res.destroy();
    });
    stream.pipe(res);
  } catch (err) {
    console.error('Download failed', errorMessage(err));
    if (!res.headersSent) res.removeHeader('Content-Disposition');
    if (!res.headersSent) res.status(502).type('text/plain').send(`Download failed: ${errorMessage(err)}`);
  }
});

const bearer = requireBearerAuth({
  verifier: provider,
  requiredScopes: [SCOPE],
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
});

// Stateless Streamable HTTP: a fresh server + transport per request.
app.post('/mcp', bearer, express.json({ limit: '4mb' }), async (req, res) => {
  const server = createMcpServer(accounts, links);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('MCP request failed', err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  }
});

app.all('/mcp', bearer, (_req, res) => {
  res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
});

setInterval(() => purgeExpired(db), 15 * 60 * 1000).unref();

const httpServer = app.listen(config.PORT, () => {
  console.log(`mailmcp listening on :${config.PORT} — public ${config.PUBLIC_URL}, MCP ${mcpUrl.href}`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    httpServer.close(() => {
      db.close();
      process.exit(0);
    });
  });
}
