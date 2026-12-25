// ============================================================
// /auth/gmail and /auth/outlook: connect a mailbox by signing in
// ============================================================
//   GET /auth/<provider>?link=<token>   connect a new mailbox (`make connect`)
//   GET /auth/<provider>?inbox=<uuid>   reconnect one that is already connected;
//                                       the MCP server hands out these links
//   GET /auth/<provider>/callback       where Google or Microsoft returns to
//
// These routes are public, so each start needs proof:
//   - a new mailbox needs a signed link that only the operator can create;
//   - a reconnect needs the inbox id, and is saved only if the account that
//     signs in is that same mailbox.
//
// The callback must arrive in the browser that started the sign-in (cookie),
// with a state value this process issued and has not seen come back yet.
// Sign-ins in progress are held in memory: a restart drops them and the person
// simply starts again.
// ============================================================

import { encryptForStorage } from "../../supabase/functions/mcp-server/storage-crypto.ts";
import {
  CONNECT_LINK_TTL_MS,
  type ConnectProvider,
  randomToken,
  toBase64Url,
  verifyConnectToken,
} from "../cli/connect-link.ts";
import type { ConnectedInbox, InboxStore } from "./inbox-store.ts";
import { ConnectError, type Env, MAIL_PROVIDERS, providerClient, type TokenResponse } from "./providers.ts";

const SIGN_IN_TTL_MS = 10 * 60 * 1000;
const ROUTE = /^\/auth\/(gmail|outlook)(\/callback)?\/?$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface PendingSignIn {
  provider: ConnectProvider;
  codeVerifier: string;
  expiresAt: number;
  /** Exactly one of these is set. */
  linkNonce: string | null;
  reconnect: ConnectedInbox | null;
}

export interface ConnectDeps {
  /** Public origin of this server, without a trailing slash. */
  appUrl: string;
  env: Env;
  store: InboxStore;
  fetcher?: typeof fetch;
  now?: () => number;
}

/** Answers the sign-in routes; returns null for every other path. */
export function createConnectHandler(deps: ConnectDeps): (req: Request) => Promise<Response | null> {
  const { appUrl, env, store } = deps;
  const fetcher = deps.fetcher ?? fetch;
  const now = deps.now ?? Date.now;
  const secureCookie = appUrl.startsWith("https://") ? "; Secure" : "";
  const pending = new Map<string, PendingSignIn>();
  /** Nonce of each link that connected a mailbox, with the time it expires. */
  const usedLinks = new Map<string, number>();

  const redirectUri = (provider: ConnectProvider) => `${appUrl}/auth/${provider}/callback`;
  const cookie = (provider: ConnectProvider, value: string, maxAge: number) =>
    `mcpe_signin_${provider}=${value}; Path=/auth/${provider}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secureCookie}`;

  function dropExpired(): void {
    for (const [state, entry] of pending) if (entry.expiresAt <= now()) pending.delete(state);
    for (const [nonce, expiresAt] of usedLinks) if (expiresAt <= now()) usedLinks.delete(nonce);
  }

  async function start(provider: ConnectProvider, params: URLSearchParams): Promise<Response> {
    const { label, clientIdVar, clientSecretVar, authorizeUrl, authorizeParams } = MAIL_PROVIDERS[provider];
    const client = providerClient(MAIL_PROVIDERS[provider], env);
    if (!client) {
      return page(503, `${label} sign-in is not set up`, `Set ${clientIdVar} and ${clientSecretVar} in .env and run “make up”.`);
    }

    const link = params.get("link");
    const inboxId = params.get("inbox");
    let linkNonce: string | null = null;
    let reconnect: ConnectedInbox | null = null;
    if (link) {
      const claims = await verifyConnectToken(link, env("ENCRYPTION_KEY") ?? "", now());
      if (!claims || claims.provider !== provider || usedLinks.has(claims.nonce)) {
        return page(403, "This link is no longer valid", `Create a new one with “make connect PROVIDER=${provider}”.`);
      }
      linkNonce = claims.nonce;
    } else if (inboxId && UUID.test(inboxId)) {
      reconnect = await store.findConnected(inboxId);
    }
    if (!linkNonce && reconnect?.provider !== provider) {
      return page(403, "A link is needed to connect a mailbox", `Create one with “make connect PROVIDER=${provider}”.`);
    }

    dropExpired();
    const state = randomToken();
    const codeVerifier = randomToken();
    pending.set(state, { provider, codeVerifier, expiresAt: now() + SIGN_IN_TTL_MS, linkNonce, reconnect });

    const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
    const target = new URL(authorizeUrl(env));
    target.search = new URLSearchParams({
      client_id: client.id,
      redirect_uri: redirectUri(provider),
      response_type: "code",
      state,
      code_challenge: toBase64Url(new Uint8Array(challenge)),
      code_challenge_method: "S256",
      ...authorizeParams(reconnect?.email_address ?? null),
    }).toString();
    return new Response(null, {
      status: 302,
      headers: {
        Location: target.href,
        "Set-Cookie": cookie(provider, state, SIGN_IN_TTL_MS / 1000),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  }

  async function exchangeCode(
    provider: ConnectProvider,
    code: string,
    codeVerifier: string,
  ): Promise<Required<Pick<TokenResponse, "access_token" | "refresh_token" | "expires_in">> & TokenResponse> {
    const { label, clientSecretVar, tokenUrl } = MAIL_PROVIDERS[provider];
    const client = providerClient(MAIL_PROVIDERS[provider], env);
    if (!client) throw new ConnectError(`${label} sign-in is not set up.`);
    const response = await fetcher(tokenUrl(env), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.id,
        client_secret: client.secret,
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri(provider),
        grant_type: "authorization_code",
      }).toString(),
    });
    const body = await response.json().catch(() => ({})) as TokenResponse & {
      error?: string;
      error_description?: string;
    };
    if (!response.ok) {
      // The provider's own words name the misconfiguration (a wrong or expired
      // secret, a redirect URI that does not match). They hold no credentials.
      console.error(`[connect] ${label} token exchange failed (HTTP ${response.status}):`, body.error, body.error_description);
      throw new ConnectError(
        body.error === "invalid_client"
          ? `${label} rejected the client. Check that ${clientSecretVar} is correct and has not expired.`
          : `${label} did not issue a token (${body.error ?? `HTTP ${response.status}`}). “make logs S=mcp-server” shows the details.`,
      );
    }
    const { access_token, refresh_token, expires_in } = body;
    if (!access_token || !refresh_token) {
      throw new ConnectError(`${label} did not grant lasting access. Please start again.`);
    }
    return { ...body, access_token, refresh_token, expires_in: expires_in ?? 3600 };
  }

  async function finish(provider: ConnectProvider, params: URLSearchParams, cookies: string): Promise<Response> {
    const { label, explainError, readGrant } = MAIL_PROVIDERS[provider];
    dropExpired();
    const state = params.get("state") ?? "";
    const signIn = pending.get(state);
    const sameBrowser = cookies.split(/;\s*/).includes(`mcpe_signin_${provider}=${state}`);
    if (!signIn || signIn.provider !== provider || !sameBrowser) {
      return page(400, "This sign-in has expired", "Open the link again and finish the sign-in in the same browser.");
    }
    pending.delete(state);

    const error = params.get("error");
    if (error) return page(400, "The mailbox was not connected", explainError(error, params.get("error_description")));
    const code = params.get("code");
    if (!code) return page(400, "The mailbox was not connected", `${label} returned no authorization code.`);

    const { linkNonce, reconnect } = signIn;
    if (linkNonce) {
      // Claimed before the first await, so two sign-ins started from one link
      // cannot both connect a mailbox. Released again if this one fails.
      if (usedLinks.has(linkNonce)) {
        return page(403, "This link is no longer valid", `Create a new one with “make connect PROVIDER=${provider}”.`);
      }
      usedLinks.set(linkNonce, now() + SIGN_IN_TTL_MS + CONNECT_LINK_TTL_MS);
    }
    try {
      const tokens = await exchangeCode(provider, code, signIn.codeVerifier);
      const grant = await readGrant(tokens, fetcher);
      if (reconnect && reconnect.email_address.toLowerCase() !== grant.email) {
        throw new ConnectError(
          `You signed in as ${grant.email}, but this link reconnects ${reconnect.email_address}. Start again with the right account.`,
        );
      }
      await store.save({
        provider,
        email_address: grant.email,
        oauth_access_token: await encryptForStorage(tokens.access_token),
        oauth_refresh_token: await encryptForStorage(tokens.refresh_token),
        oauth_token_expires_at: new Date(now() + tokens.expires_in * 1000).toISOString(),
        oauth_scope: grant.scope,
      });
      return page(200, "Mailbox connected", `${grant.email} is ready to use. You can close this window.`);
    } catch (err) {
      if (linkNonce) usedLinks.delete(linkNonce);
      if (err instanceof ConnectError) return page(400, "The mailbox was not connected", err.message);
      console.error(`[connect] ${label} sign-in failed:`, err instanceof Error ? err.message : err);
      return page(500, "The mailbox was not connected", "Something went wrong on this server. “make logs S=mcp-server” shows the details.");
    }
  }

  return async (req) => {
    const url = new URL(req.url);
    const route = ROUTE.exec(url.pathname);
    if (!route) return null;
    const provider = route[1] as ConnectProvider;
    if (req.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
    if (!route[2]) return await start(provider, url.searchParams);
    const response = await finish(provider, url.searchParams, req.headers.get("cookie") ?? "");
    response.headers.set("Set-Cookie", cookie(provider, "", 0));
    return response;
  };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(status: number, title: string, message: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: light dark; }
body { font: 16px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 15vh auto 0; padding: 0 1.5rem; }
h1 { font-size: 1.4rem; line-height: 1.3; }
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
</main>
</body>
</html>
`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
