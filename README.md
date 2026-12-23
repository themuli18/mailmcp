# mailmcp

This is a remote MCP server that gives Claude (claude.ai, Claude Desktop, mobile and Claude Code) access to **several Google accounts at once**, covering Gmail, Calendar and Drive. Every tool takes an `account` (an email or an alias), and the search/list tools also accept `"all"`.

**Access policy:**
- Gmail, Calendar and Drive can all be read.
- Gmail can **only create drafts**. The server has no send tool, so you send drafts yourself from Gmail.
- Calendar events can be created and updated. Invitations are only emailed when `sendUpdates` is set.

## Tools

| Area | Tools |
|---|---|
| Accounts | `list_accounts` |
| Gmail | `gmail_search`★, `gmail_get_thread`, `gmail_get_message`, `gmail_list_labels`, `gmail_get_attachment`, `gmail_download_attachment`, `gmail_list_drafts`, `gmail_create_draft`, `gmail_update_draft` |
| Calendar | `calendar_list_calendars`, `calendar_list_events`★, `calendar_get_event`, `calendar_create_event`, `calendar_update_event`, `calendar_freebusy`★ |
| Drive | `drive_search`★, `drive_list_recent`★, `drive_list_folder`, `drive_get_metadata`, `drive_read_file`, `drive_download_file` |

★ means the tool accepts `account: "all"`. It runs against every account in parallel and tags each result with the account it came from.

## Reading and downloading files

`gmail_get_attachment` and `drive_read_file` return a file's content so Claude can read it:

| File | Returned as |
|---|---|
| PDF | text, with page markers. A scanned PDF comes back as page images. `pages: "1-3"` returns any PDF's pages as images (max 10 per call). |
| Word (`.docx`), PowerPoint (`.pptx`) | text. Slides include speaker notes. |
| Excel (`.xlsx`), Google Sheets | CSV, every visible sheet. `sheet` picks one by name or position. Dates are ISO. |
| Google Docs / Slides | Markdown / text. `pages` returns page images from the PDF export. |
| Images | image. Large ones are scaled down to 1568 px. |
| Text, CSV, HTML, JSON, `.eml` … | text |
| Zip | file listing |

Long text is paged with `offset` (the result gives `nextOffset`). An attachment is picked by `partId` or `filename`; a message with one attachment needs neither. Drive tools take a file id or a Drive/Docs URL, and follow shortcuts.

`gmail_download_attachment` and `drive_download_file` return a **download link** for the file itself, of any type. Google Docs, Sheets and Slides are converted to docx, xlsx and pptx, or to the `format` you ask for (`pdf`, `csv`, `md`, …).

A download link is `PUBLIC_URL/dl/<token>/<filename>`. It needs no sign-in, so anyone who has the link can fetch that one file until it expires after 15 minutes. The token is 256 random bits, only its hash is stored, and the file is streamed from Google at download time, never kept on the server.

Images and PDF pages are rendered in a short-lived child process (`src/google/render-child.ts`), because the native canvas library can crash on a damaged file.

## How it works

```
Claude ──HTTPS──► Cloudflare tunnel (mailmcp.example.com) ──► 127.0.0.1:2310 ──► container :3000
```

There are two separate OAuth layers:

1. **Claude → mailmcp.** mailmcp is its own OAuth 2.1 authorization server, using the MCP SDK's `mcpAuthRouter` with dynamic client registration and PKCE. When a client connects, you sign in with Google on `/consent` and approve it. Only emails listed in `OWNER_EMAILS` can do this.
2. **mailmcp → Google.** Each account is connected once at `/accounts`. Its refresh token is stored in SQLite, AES-256-GCM encrypted with `TOKEN_ENC_KEY`.

The main files:
- `src/server.ts`: Express app, OAuth router, and a stateless Streamable HTTP `/mcp` endpoint
- `src/tools/index.ts`: tool definitions and the `all` fan-out
- `src/google/*`: Gmail, Calendar and Drive calls, MIME parsing and building, and file reading (`extract.ts`, `office.ts`)
- `src/downloads.ts`: the short-lived download links
- `src/auth/*`: the MCP OAuth provider and the signed owner-session cookie
- `src/web/*`: the admin and consent pages

## Install

mailmcp is self-hosted: you run one container, on any machine that stays on (a home server, a Mac mini, a VPS), and reach it through a public HTTPS hostname. You bring your own Google Cloud OAuth client, so your mail never passes through anyone else's service.

You need:
- a machine with Docker and Docker Compose
- a domain on Cloudflare (the free plan is enough) for the tunnel. Any other HTTPS reverse proxy works too.
- a Google account to create the OAuth client

The steps below use `mailmcp.example.com`. Replace it with your own hostname everywhere.

### 1. Google OAuth setup

1. In the [Google Cloud console](https://console.cloud.google.com), create a project and enable the **Gmail API**, **Google Calendar API** and **Google Drive API** (APIs & Services → Library).
2. Set up the OAuth consent screen (Google Auth Platform → Branding / Audience / Data access):
   1. Set the user type to **External**.
   2. Add the scopes `gmail.readonly`, `gmail.compose`, `calendar.readonly`, `calendar.events`, `drive.readonly`, `openid` and `email`.
   3. **Publish the app ("In production").** In Testing mode, Google expires refresh tokens after 7 days and you would have to reconnect every account weekly.
   4. You don't need Google's verification for personal use. When you connect an account, click through the "Google hasn't verified this app" warning (Advanced → continue). Unverified apps are limited to 100 users.
3. Create the credential: **Clients → Create client → Web application**.
   1. Add the authorized redirect URI `https://mailmcp.example.com/google/callback`.
   2. For local development, also add `http://localhost:3000/google/callback`.
   3. Keep the client ID and client secret for the next step.
4. For each **Google Workspace** domain you want to connect, an admin has to trust the client: Admin console → Security → Access and data control → API controls → Manage third-party app access, and add the client ID as **Trusted**. Otherwise the Gmail and Drive scopes are blocked.

### 2. Configure

```bash
git clone https://github.com/themuli18/mailmcp.git
cd mailmcp
cp .env.example .env
```

Fill in `.env`:

| Variable | Value |
|---|---|
| `PUBLIC_URL` | `https://mailmcp.example.com`, no trailing slash |
| `OWNER_EMAILS` | The Google accounts allowed to sign in to `/accounts` and approve MCP clients, comma-separated |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | From step 1 |
| `TOKEN_ENC_KEY` | `openssl rand -hex 32`. Encrypts the stored Google refresh tokens. |
| `SESSION_SECRET` | `openssl rand -hex 32`. Signs the admin session cookie. |
| `CONTACT_EMAIL` | Optional. Shown on `/privacy` and `/terms`; defaults to the first owner email. |
| `HOST_PORT` | Optional. The local port Docker binds, default `2310`. |

`.env` is git-ignored. Keep a copy of it somewhere safe: without `TOKEN_ENC_KEY` the stored accounts can't be read.

### 3. Run

```bash
docker compose up -d --build
curl http://127.0.0.1:2310/healthz
```

The container listens on `127.0.0.1:2310` only, so it is reachable from the tunnel on the same host but not from the network. The database lives in the Docker volume `mailmcp-data`.

### 4. Cloudflare tunnel

A Cloudflare tunnel gives the server a public HTTPS hostname without opening a port on your router or having a static IP. Install [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) on the same host, then:

```bash
cloudflared tunnel login                 # pick your domain in the browser
cloudflared tunnel create mailmcp        # prints the tunnel ID, writes ~/.cloudflared/<ID>.json
```

Create `~/.cloudflared/config.yml`:

```yaml
tunnel: <TUNNEL-ID>
credentials-file: /home/you/.cloudflared/<TUNNEL-ID>.json

ingress:
  - hostname: mailmcp.example.com
    service: http://localhost:2310
  - service: http_status:404
```

If you already run a tunnel, add only the `hostname` rule, above the `http_status:404` catch-all.

```bash
cloudflared tunnel route dns mailmcp mailmcp.example.com   # creates the DNS record
cloudflared tunnel run mailmcp                             # test it in the foreground
sudo cloudflared service install                           # then run it as a service
```

Check it from outside: `curl https://mailmcp.example.com/healthz`.

**Don't put Cloudflare Access in front of this hostname.** It breaks the OAuth flow that claude.ai uses to connect, and the server does its own authentication.

### 5. Connect accounts and clients

1. Open `https://mailmcp.example.com/accounts`, sign in with an owner account, and click **Connect Google account** for each account. Give each one an alias, e.g. `personal` or `work`.
2. **claude.ai / Claude Desktop / mobile:** go to Settings → Connectors → Add custom connector and enter `https://mailmcp.example.com/mcp`.
3. **Claude Code:** run `claude mcp add --transport http --scope user mailmcp https://mailmcp.example.com/mcp`, then `/mcp` to authenticate.

## Several instances

You can run more than one instance on a host, for example one for yourself and one for your family. Give each its own checkout directory, `.env`, `HOST_PORT` and tunnel hostname.

Each instance has its own database, `TOKEN_ENC_KEY`, `SESSION_SECRET` and `OWNER_EMAILS`. They can share one Google OAuth client, with one redirect URI per hostname. Google tracks access per Google account per client, so revoking an account in one instance also revokes it in every other instance where that account is connected.

## Deploy to a remote host

`scripts/deploy.sh` deploys from your own machine to a Docker host over ssh. It writes the instance's `.env` on the host, sets the checkout there to the latest `main`, rebuilds, restarts, and checks `/healthz`.

```bash
mkdir -p private
cp scripts/deploy.conf.example private/deploy.conf   # set the host and your instances
scripts/deploy.sh --dry-run         # shows what it would do
scripts/deploy.sh                   # deploys the "default" instance
scripts/deploy.sh family            # deploys another instance
```

`private/` is git-ignored, so it is the place for your own hostnames, deploy config and notes. Keep it in a private repository of its own if you want it backed up. The config can also load the variables from a secrets manager instead of env files; see the example file.

## Development

```bash
npm install
npm test            # unit tests
npm run typecheck
set -a; source .env; set +a                          # the server reads its config from the environment
PUBLIC_URL=http://localhost:3000 npm run dev
npx @modelcontextprotocol/inspector                  # → http://localhost:3000/mcp
```

Node 22.13 or newer.

## Operations

- **Logs:** `docker compose logs -f` in the checkout on the host.
- **Data:** everything lives in the Docker volume `mailmcp-data`. If you lose it, reconnect the accounts and re-authorize the clients.
- **Revoked accounts:** a revoked or expired Google grant makes the account show as *needs reconnect* in `/accounts` and `list_accounts`. The other accounts keep working.
- **Rotating `TOKEN_ENC_KEY`:** this makes every stored Google token unreadable, so all accounts have to be reconnected.
- **Updating:** `git pull && docker compose up -d --build`, or `scripts/deploy.sh`.

## License

[MIT](LICENSE)
