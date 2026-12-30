# Self-host MCPEmails

Run the **exact MCP server that powers [mcpemails.com](https://mcpemails.com)** on your own
machine, against your own database. Your mailbox credentials never leave infrastructure you
control: they are encrypted with a key only you hold, decrypted only in your container, at the
moment a tool call needs them. No account, no API keys held by us, no Stripe, no telemetry.

This is part of our [trust & security commitment](https://mcpemails.com/security): the server is
open and auditable, and you can verify "email is fetched live and never stored" by running it
yourself and watching the network.

> **Scope.** This is the headless server: the MCP endpoint, its database, and a CLI to connect
> mailboxes and mint keys. Fastmail, iCloud, Yahoo, Zoho, Yandex and any other IMAP host connect with
> an app password. Gmail, Google Workspace, Outlook.com and Microsoft 365 connect by
> [signing in](#gmail-and-microsoft-365), through a Google Cloud or Microsoft Entra app that you
> register yourself. The web dashboard is part of the hosted product and is not included.

---

## What you get

```
┌──────────────┐   JSON-RPC over HTTP    ┌─────────────────────────────┐
│  MCP client  │  Authorization: Bearer  │  mcp-server  (Deno)         │
│ Claude/Cursor│ ─────────────────────▶  │  decrypts creds, fetches    │ ──▶ your mail
└──────────────┘     mcpe_… API key      │  live from your provider    │     (IMAP/SMTP, Gmail
                                         │                             │      API, MS Graph)
                                         └────────────┬────────────────┘
                                                      │ supabase-js
                                         ┌────────────▼───────┐  ┌──────────────┐
                                         │ gateway (nginx)    │─▶│ PostgREST    │
                                         └────────────────────┘  └──────┬───────┘
                                                                        │
                                                                 ┌──────▼───────┐
                                                                 │ Postgres     │
                                                                 │ encrypted    │
                                                                 │ creds at rest│
                                                                 └──────────────┘
```

Four small containers, all on a private network. The MCP server is published only to
`127.0.0.1` by default, so its bearer-token endpoint is not reachable from your LAN or the
internet.

| Service | Image | Role |
| --- | --- | --- |
| `db` | `postgres:16` + baked schema | Stores inboxes (encrypted creds), hashed API keys, activity log, scheduled sends |
| `postgrest` | `postgrest/postgrest` | The REST layer the server talks to (`supabase-js`) |
| `gateway` | `nginx` | Exposes PostgREST under the `/rest/v1/` path the server expects |
| `mcp-server` | built from this repo's `supabase/functions/mcp-server` | The MCP server itself, plus the Google and Microsoft sign-in under `/auth/` (`self-host/server`) |
| `dispatcher` *(optional)* | `curlimages/curl` | Flushes scheduled sends once a minute |

## Requirements

- Docker + Docker Compose (Docker Desktop, or Docker Engine + the compose plugin)
- `make` (optional but recommended, every command below has a raw `docker compose` equivalent)

Nothing else. No Node, Deno, Supabase CLI, or database install on the host.

## Quick start

```bash
cd self-host

# 1. Generate secrets (encryption key, DB passwords, signed PostgREST tokens).
#    Writes .env. Run once, keep it private.
make setup

# 2. Build and start the stack.
make up

# 3. Connect a mailbox (app password, never your main account password).
#    The password is read from the IMAP_PASSWORD env var so it stays out of shell history.
export IMAP_PASSWORD='your-app-specific-password'
make provision \
  EMAIL=you@example.com \
  IMAP_HOST=imap.fastmail.com  SMTP_HOST=smtp.fastmail.com \
  IMAP_PORT=993 SMTP_PORT=465 \
  SERVICE=fastmail

# 4. Mint an MCP API key (printed once, copy it now).
make key NAME="my agent"
```

Now point any MCP client at **`http://localhost:8787`** with the key as a bearer token:

```jsonc
{
  "mcpServers": {
    "mcpemails": {
      "url": "http://localhost:8787",
      "headers": { "Authorization": "Bearer mcpe_your_key_here" }
    }
  }
}
```

Start a session with `inbox_list`; the server exposes the same action-based tools as the
hosted product. A key issued by `mcpe`, whose scopes stop short of `manage:automations`, gets
`inbox_list`, `email_read`, `email_organize`, `email_search_and_move`, `email_delete`,
`email_compose`, `folder_list`,
`folder`, `draft_list`, `draft`, `schedule_list`, `schedule`, `signature_get`, `signature_set`
and `contact_search`. The read-only halves (`folder_list`, `draft_list`, `schedule_list`,
`signature_get`) were split out of their write tools on 2026-09-09; the old combined shapes are
still accepted on the wire but are no longer advertised, and `signature` is gone from
`tools/list` entirely in favour of `signature_get` and `signature_set`. `email_search_and_move`
was split out the same day for the opposite reason: annotations are per tool, so the one
destructive action in `email_organize` was making every archive and mark-as-read prompt for
permission. `email_organize{action:"search_and_move"}` is still accepted, just not advertised.

## Remote access (HTTPS only)

The default endpoint is intentionally local-only. Do **not** make port `8787` public with a
firewall rule, router port-forward, or a Compose port override: it carries bearer tokens over
plain HTTP.

To let a remote MCP client connect, use the included Caddy HTTPS proxy. Before starting it,
create an `A`/`AAAA` DNS record for a hostname you control and point it at this host, then make
ports 80 and 443 reachable from the internet. Caddy uses port 80 for ACME validation and redirects
all HTTP traffic to HTTPS.

Then set these three values in `.env` and run `make up`:

```bash
MCP_PUBLIC_HOST=mcp.example.com
APP_URL=https://mcp.example.com
COMPOSE_FILE=docker-compose.yml:docker-compose.tls.yml
```

`COMPOSE_FILE` makes every `make` command include the proxy, so a later `make up` keeps it running.

Configure the remote client with `https://mcp.example.com` and the same `Authorization: Bearer`
header shown above. In Claude, add a custom connector with that URL, choose “API key” as the
sign-in method, paste the `mcpe_` key and send it as “Authorization: Bearer”.

The base stack's `127.0.0.1:8787` listener remains local-only; Caddy reaches
the MCP container over Docker's private network. For an existing reverse proxy, proxy to
`http://127.0.0.1:8787`, terminate TLS there, preserve the `Authorization` header, and set
`APP_URL` to the resulting `https://` URL. Never expose the upstream HTTP listener directly.

## Gmail and Microsoft 365

These mailboxes connect by signing in with Google or Microsoft. Both require an app registration that
belongs to you; nothing goes through mcpemails.com. You register the app once and can then connect
any number of accounts through it.

Set up [remote access](#remote-access-https-only) first if you want it, because the redirect address
you register has to match `APP_URL`. Without it, use `http://localhost:8787` in place of
`https://mcp.example.com` below. If that server is another machine, forward the port while you sign in:
`ssh -L 8787:localhost:8787 your-server`.

### Google

1. Create a project in the [Google Cloud console](https://console.cloud.google.com/) and enable the
   **Gmail API** for it.
2. Configure the OAuth consent screen (Google Auth Platform).
   - If all your accounts are in one Google Workspace organisation, choose the audience **Internal**.
   - Otherwise choose **External** and set the publishing status to **In production**. While the app is
     in *Testing*, Google ends every sign-in after 7 days. You do not need to submit the app for
     verification for your own use. Google then shows a warning during sign-in, which you continue
     past under “Advanced”, and limits the app to 100 accounts.
3. Create an OAuth client of type **Web application** with this authorised redirect URI:
   `https://mcp.example.com/auth/gmail/callback`
4. Put the client ID and secret into `.env` as `GMAIL_CLIENT_ID` and `GMAIL_CLIENT_SECRET`.

A Workspace administrator can block apps that are not approved. In that case the app has to be
trusted in the Google Admin console under Security → API controls.

### Microsoft

1. In the [Entra admin center](https://entra.microsoft.com/), create an app registration. Under
   “Supported account types”, choose accounts in any organisation **and personal Microsoft accounts**
   if you also want to connect Outlook.com, or only your own organisation if you do not.
2. Add a platform of type **Web** with this redirect URI:
   `https://mcp.example.com/auth/outlook/callback`
3. Under “API permissions”, add these delegated Microsoft Graph permissions: `Mail.ReadWrite`,
   `Mail.Send`, `offline_access`, `openid`, `profile`, `email`. Then select **Grant admin consent**.
   Many organisations do not let users approve mail access themselves.
4. Create a client secret and note when it expires. Once it has expired, no Microsoft mailbox can be
   reached until you put a new one into `.env`.
5. Put the application ID and the secret **value** into `.env` as `OUTLOOK_CLIENT_ID` and
   `OUTLOOK_CLIENT_SECRET`. If the app is limited to your organisation, set `OUTLOOK_TENANT_ID` to its
   tenant ID.

### Connect the mailboxes

```bash
make up                           # apply the changed .env
make connect PROVIDER=gmail       # or PROVIDER=outlook
```

`make connect` prints a link. Open it in any browser and sign in to the mailbox you want to connect.
The link is valid for 15 minutes and connects one mailbox, so run the command again for each further
account. If the address was connected with an app password before, the sign-in replaces it.

When a sign-in stops working, for example after a password change, the server's answer contains a link
to renew it. That link works without `make connect` and accepts only the same mailbox. Unused Outlook
mailboxes are kept signed in automatically. Google ends a sign-in that has not been used for six
months.

## Common provider presets

| Provider | `SERVICE` | `IMAP_HOST` | `SMTP_HOST` | Ports |
| --- | --- | --- | --- | --- |
| Fastmail | `fastmail` | `imap.fastmail.com` | `smtp.fastmail.com` | 993 / 465 |
| iCloud | `icloud` | `imap.mail.me.com` | `smtp.mail.me.com` | 993 / 587 |
| Yahoo | `yahoo` | `imap.mail.yahoo.com` | `smtp.mail.yahoo.com` | 993 / 465 |
| Zoho | `zoho` | `imap.zoho.com` | `smtp.zoho.com` | 993 / 465 |
| Yandex | `yandex` | `imap.yandex.com` | `smtp.yandex.com` | 993 / 465 |
| Any IMAP host | `generic` | *your host* | *your host* | usually 993 / 465 |

> All of these require an **app-specific password** (not your login password), and IMAP/SMTP access
> enabled in the provider's settings. If the SMTP host uses STARTTLS, use port 587; implicit TLS is
> 465, `make provision` picks the right handshake from the port.

For iCloud, create the password at [account.apple.com](https://account.apple.com/) under
“App-Specific Passwords”:

```bash
export IMAP_PASSWORD='xxxx-xxxx-xxxx-xxxx'
make provision EMAIL=you@icloud.com SERVICE=icloud \
  IMAP_HOST=imap.mail.me.com SMTP_HOST=smtp.mail.me.com SMTP_PORT=587
```

If the address uses your own domain with iCloud+, add `USERNAME=` with your `@icloud.com` address.

## Managing the instance

| Command | What it does |
| --- | --- |
| `make up` / `make down` | Start / stop (data is preserved) |
| `make up SCHEDULER=1` | Also run the scheduled-send dispatcher |
| `make ps` / `make logs` | Status / tail logs (`make logs S=mcp-server` to scope) |
| `make inboxes` | List connected inboxes |
| `make keys` | List active API keys (prefixes only) |
| `make key NAME=… SCOPES=read:email,send:email INBOX=you@example.com EXPIRES_DAYS=90` | Mint a scoped, optionally inbox-restricted, expiring key |
| `make revoke PREFIX=mcpe_ab1` | Revoke a key by prefix |
| `make provision …` | Connect another mailbox with an app password |
| `make connect PROVIDER=gmail` | Print a link that connects a Google mailbox (`outlook` for Microsoft) |
| `make migrate` | Upgrade the database schema after pulling a new version (safe to re-run) |
| `make psql` | Open a `psql` shell |
| `make dispatch` | Manually flush due scheduled sends |
| `make destroy` | Stop and **delete all data** |

Scopes (grant the minimum your agent needs): `read:email`, `send:email`, `manage:folders`,
`delete:email`, `manage:drafts`, `manage:contacts`, `schedule:email`. A key with no `--scopes`
gets all of them; restrict with `INBOX=` to bind a key to specific mailboxes.

## Attachments

An assistant cannot pass a larger file through the conversation. It asks the server for an upload link
instead (`draft` with `action: "upload_link"`) and gets two addresses that take the same file: one for
`curl -T`, for assistants with a shell, and a page for your browser. The assistant then attaches the
file by its `upload_id`.

A link takes one file of up to 15 MB and works for two hours. The files stay in the memory of the
`mcp-server` container, never on disk, and are dropped after those two hours or when it restarts. The
links start with `APP_URL`, so the assistant or your browser has to reach the server there.

## Scheduled sends

The hosted product dispatches scheduled mail with `pg_cron` + Vault. The self-host stack replaces
that with a tiny poller: run `make up SCHEDULER=1` and the `dispatcher` container POSTs to
`/dispatch` (guarded by `DISPATCH_SECRET`) every minute. Prefer your own scheduler? Leave it off and
hit the endpoint yourself, e.g. from host cron:

```bash
curl -fsS -X POST -H "X-Dispatch-Secret: $DISPATCH_SECRET" http://localhost:8787/dispatch
```

## Security notes

- **Credentials at rest** are AES-256-GCM ciphertext, keyed by `ENCRYPTION_KEY` in your `.env`.
  Losing or rotating that key makes existing stored credentials undecryptable, back it up, never
  commit it. The same key encrypts scheduled-send payloads.
- **API keys** are stored only as SHA-256 hashes (`mcpe_` + 64 hex). The plaintext is shown once at
  creation and never recoverable.
- **Network exposure:** the database and PostgREST are not published, and the MCP server binds to
  `127.0.0.1` by default. For remote clients, use the included `docker-compose.tls.yml` Caddy
  proxy or an equivalent TLS-terminating reverse proxy. Set `APP_URL` to the public `https://` URL
  and do not publish or port-forward the plaintext MCP port.
- **Mailbox sign-in:** the `/auth/` routes are reachable wherever the MCP server is. Connecting a new
  mailbox needs a link signed with your `ENCRYPTION_KEY`, and renewing one needs its inbox ID and a
  sign-in to that same mailbox. The Google and Microsoft client secrets stay in `.env`.
- **Uploads:** `/upload/` accepts a file only with the random token of a link that was issued to an API
  key. The token allows one upload and no download.
- **No outbound calls to us.** The only network the server makes is to your mail provider and your
  own Postgres. Verify it: `make logs S=mcp-server` and watch.
- **Single-tenant.** One workspace, one operator, is seeded for you. Multi-user workspaces, roles and
  the web dashboard (with its activity log) are hosted-only features.

## How it maps to the hosted product

The `mcp-server` container runs `supabase/functions/mcp-server/` **unmodified**, the same code as
production, behind a small entry point (`self-host/server/`) that adds the mailbox sign-in and
holds uploaded attachments. The only differences are operational, not behavioral:

| | Hosted (mcpemails.com) | Self-host |
| --- | --- | --- |
| Backend | Supabase (Postgres + PostgREST + Auth + Vault + cron) | Postgres + PostgREST only |
| Schema | 200+ migrations (auth, billing, OAuth clients, partitioned logs) | one consolidated, dependency-free schema |
| Connect a mailbox | Web dashboard | `make provision` or `make connect` |
| Mint a key | Web dashboard | `make key` |
| Scheduled-send cron | `pg_cron` + Vault | a 60-second `curl` loop (or your own cron) |
| Gmail / Outlook OAuth | Shared MCPEmails app | Your own Google Cloud and Entra apps |

## Troubleshooting

- **Every tool except `inbox_list` says "No inbox matches", or reads fail with "Failed to decode
  base64"**, the database was created by an older version of this repo. The schema is only applied
  on first start, so pull, then run `make up` and `make migrate`. It adds what is missing and
  converts stored credentials in place; your inboxes and keys are kept.
- **`postgrest` keeps restarting**, usually a stale volume from a previous `.env`. `make destroy`
  then `make up` to reinitialize the database with the current secrets.
- **`make setup` says `.env` already exists**, it refuses to overwrite, because regenerating
  `ENCRYPTION_KEY` would orphan stored credentials. Delete `.env` deliberately to start clean.
- **Google says `redirect_uri_mismatch`, or Microsoft says `AADSTS50011`**, the redirect URI
  registered with the provider is not exactly `APP_URL` plus `/auth/gmail/callback` or
  `/auth/outlook/callback`.
- **Gmail asks for a new sign-in every week**, the Google app is still in *Testing*. Set it to
  *In production* and connect the mailbox once more.
- **Every Microsoft mailbox fails at the same time**, the client secret has probably expired. Create a
  new one, update `.env` and run `make up`. The mailboxes do not have to be connected again.
- **iCloud or another host on port 587 receives but cannot send**, the mailbox was connected by an
  older version that stored the wrong encryption mode. Run its `make provision` command again.
- **Auth errors from your client**, confirm the key is active (`make keys`) and the scope it needs
  is granted; the server returns `401` for unknown/expired keys, `403` for missing scopes.
