import { assert, assertEquals, assertMatch, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { decryptStoredToken } from "../../supabase/functions/mcp-server/storage-crypto.ts";
import { CONNECT_LINK_TTL_MS, type ConnectProvider, mintConnectToken, verifyConnectToken } from "../cli/connect-link.ts";
import { createConnectHandler } from "./connect.ts";
import type { ConnectedInbox, InboxStore, OAuthInbox } from "./inbox-store.ts";

const KEY = "ab".repeat(32);
Deno.env.set("ENCRYPTION_KEY", KEY);

const APP_URL = "https://mcp.example.com";
const INBOX_ID = "11111111-2222-4333-8444-555555555555";
const CONFIG: Record<string, string> = {
  ENCRYPTION_KEY: KEY,
  GMAIL_CLIENT_ID: "google-id",
  GMAIL_CLIENT_SECRET: "google-secret",
  OUTLOOK_CLIENT_ID: "microsoft-id",
  OUTLOOK_CLIENT_SECRET: "microsoft-secret",
  OUTLOOK_TENANT_ID: "common",
};

function jwt(claims: Record<string, unknown>): string {
  return `e30.${btoa(JSON.stringify(claims)).replace(/=+$/, "")}.sig`;
}

const GOOGLE_TOKENS = {
  access_token: "google-access",
  refresh_token: "google-refresh",
  expires_in: 3599,
  scope: "openid https://www.googleapis.com/auth/gmail.modify",
};
const MICROSOFT_TOKENS = {
  access_token: "ms-access",
  refresh_token: "ms-refresh",
  expires_in: 3600,
  scope: "Mail.ReadWrite Mail.Send",
  id_token: jwt({ email: "Me@Example.com" }),
};

interface Setup {
  config?: Record<string, string>;
  inbox?: ConnectedInbox;
  /** Answers by URL prefix; defaults are a provider that agrees to everything. */
  answers?: Record<string, () => Response>;
}

function setup({ config = CONFIG, inbox, answers = {} }: Setup = {}) {
  const saved: OAuthInbox[] = [];
  const tokenRequests: URLSearchParams[] = [];
  const clock = { now: Date.UTC(2026, 0, 1) };
  const all: Record<string, () => Response> = {
    "https://oauth2.googleapis.com/token": () => Response.json(GOOGLE_TOKENS),
    "https://gmail.googleapis.com/": () => Response.json({ emailAddress: "Me@Example.com" }),
    "https://login.microsoftonline.com/common/oauth2/v2.0/token": () => Response.json(MICROSOFT_TOKENS),
    "https://graph.microsoft.com/": () => Response.json({ id: "inbox" }),
    ...answers,
  };
  const store: InboxStore = {
    findConnected: (id) => Promise.resolve(inbox?.id === id ? inbox : null),
    save: (row) => (saved.push(row), Promise.resolve()),
    idleOutlook: () => Promise.resolve([]),
    updateTokens: () => Promise.resolve(),
    markError: () => Promise.resolve(),
  };
  const handler = createConnectHandler({
    appUrl: APP_URL,
    env: (name) => config[name],
    store,
    now: () => clock.now,
    fetcher: (input, init) => {
      const url = String(input);
      const match = Object.keys(all).find((prefix) => url.startsWith(prefix));
      if (!match) throw new Error(`unexpected request to ${url}`);
      if (init?.method === "POST") tokenRequests.push(new URLSearchParams(String(init.body)));
      return Promise.resolve(all[match]());
    },
  });
  const get = async (path: string, cookie = "") => {
    const response = await handler(new Request(APP_URL + path, { headers: { cookie } }));
    assert(response, `${path} is a sign-in route`);
    return response;
  };
  const link = async (provider: ConnectProvider) =>
    `/auth/${provider}?link=${await mintConnectToken(provider, KEY, clock.now)}`;
  /** Starts a sign-in and returns what the browser would bring back. */
  const begin = async (path: string) => {
    const response = await get(path);
    assertEquals(response.status, 302, await response.text());
    const authorize = new URL(response.headers.get("location")!);
    const cookie = response.headers.get("set-cookie")!.split(";")[0];
    const provider = path.split(/[/?]/)[2];
    const callback = `/auth/${provider}/callback?code=the-code&state=${authorize.searchParams.get("state")}`;
    return { authorize, cookie, callback };
  };
  return { handler, get, link, begin, saved, tokenRequests, clock };
}

Deno.test("other paths are left to the MCP server", async () => {
  const { handler } = setup();
  for (const path of ["/", "/dispatch", "/auth", "/auth/fastmail", "/auth/gmail/other", "/x/auth/gmail"]) {
    assertEquals(await handler(new Request(APP_URL + path)), null, path);
  }
});

Deno.test("a new Gmail mailbox is stored with encrypted tokens", async () => {
  const t = setup();
  const { authorize, cookie, callback } = await t.begin(await t.link("gmail"));
  assertEquals(authorize.origin + authorize.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assertEquals(authorize.searchParams.get("redirect_uri"), `${APP_URL}/auth/gmail/callback`);
  assertEquals(authorize.searchParams.get("access_type"), "offline");
  assertEquals(authorize.searchParams.get("code_challenge_method"), "S256");
  assertStringIncludes(authorize.searchParams.get("scope")!, "gmail.modify");

  const response = await t.get(callback, cookie);
  assertEquals(response.status, 200);
  assertStringIncludes(await response.text(), "me@example.com is ready to use");

  const [row] = t.saved;
  assertEquals([row.provider, row.email_address], ["gmail", "me@example.com"]);
  assertEquals(await decryptStoredToken(row.oauth_access_token!), "google-access");
  assertEquals(await decryptStoredToken(row.oauth_refresh_token!), "google-refresh");
  assertEquals(row.oauth_token_expires_at, new Date(t.clock.now + 3599_000).toISOString());

  // The verifier sent with the code is the one the challenge was made from.
  const verifier = t.tokenRequests[0].get("code_verifier")!;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  assertEquals(authorize.searchParams.get("code_challenge"), challenge);
});

Deno.test("a new Microsoft mailbox uses the configured tenant", async () => {
  const tenant = "0f0f0f0f-1111-4222-8333-444444444444";
  const t = setup({
    config: { ...CONFIG, OUTLOOK_TENANT_ID: tenant },
    answers: { [`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`]: () => Response.json(MICROSOFT_TOKENS) },
  });
  const { authorize, cookie, callback } = await t.begin(await t.link("outlook"));
  assertEquals(authorize.pathname, `/${tenant}/oauth2/v2.0/authorize`);
  assertStringIncludes(authorize.searchParams.get("scope")!, "offline_access");
  assertEquals((await t.get(callback, cookie)).status, 200);
  assertEquals([t.saved[0].provider, t.saved[0].email_address], ["outlook", "me@example.com"]);
});

Deno.test("a sign-in cannot be started without a valid link", async () => {
  const t = setup();
  const good = await t.link("gmail");
  const forged = `/auth/gmail?link=${await mintConnectToken("gmail", "cd".repeat(32), t.clock.now)}`;
  const otherProvider = (await t.link("outlook")).replace("/auth/outlook", "/auth/gmail");
  for (const path of ["/auth/gmail", "/auth/gmail?link=", "/auth/gmail?link=x.y", forged, otherProvider, good + "A"]) {
    assertEquals((await t.get(path)).status, 403, path);
  }
  t.clock.now += CONNECT_LINK_TTL_MS;
  assertEquals((await t.get(good)).status, 403, "expired");
});

Deno.test("a link connects one mailbox", async () => {
  const t = setup();
  const link = await t.link("gmail");
  const first = await t.begin(link);
  const second = await t.begin(link);
  assertEquals((await t.get(first.callback, first.cookie)).status, 200);
  assertEquals((await t.get(second.callback, second.cookie)).status, 403);
  assertEquals((await t.get(link)).status, 403);
  assertEquals(t.saved.length, 1);
});

Deno.test("a link survives a failed attempt", async () => {
  let refuse = true;
  const t = setup({
    answers: {
      "https://oauth2.googleapis.com/token": () =>
        refuse ? Response.json({ error: "invalid_client" }, { status: 401 }) : Response.json(GOOGLE_TOKENS),
    },
  });
  const link = await t.link("gmail");
  const first = await t.begin(link);
  const failed = await t.get(first.callback, first.cookie);
  assertEquals(failed.status, 400);
  assertStringIncludes(await failed.text(), "GMAIL_CLIENT_SECRET");
  refuse = false;
  const second = await t.begin(link);
  assertEquals((await t.get(second.callback, second.cookie)).status, 200);
});

Deno.test("the callback needs the browser that started, once, in time", async () => {
  const t = setup();
  const a = await t.begin(await t.link("gmail"));
  assertEquals((await t.get(a.callback)).status, 400, "no cookie");
  assertEquals((await t.get(a.callback, "mcpe_signin_gmail=other")).status, 400, "another browser");
  assertEquals((await t.get(a.callback.replace("gmail", "outlook"), a.cookie)).status, 400, "another provider");
  assertEquals((await t.get(a.callback, a.cookie)).status, 200);
  assertEquals((await t.get(a.callback, a.cookie)).status, 400, "replayed");

  const b = await t.begin(await t.link("gmail"));
  t.clock.now += 11 * 60 * 1000;
  assertEquals((await t.get(b.callback, b.cookie)).status, 400, "too late");
  assertEquals(t.saved.length, 1);
});

Deno.test("a reconnect needs a known inbox and the same mailbox", async () => {
  const inbox = { id: INBOX_ID, provider: "gmail", email_address: "Me@example.com" };
  const same = setup({ inbox });
  const { authorize, cookie, callback } = await same.begin(`/auth/gmail?inbox=${INBOX_ID}`);
  assertEquals(authorize.searchParams.get("login_hint"), "Me@example.com");
  assertEquals((await same.get(callback, cookie)).status, 200);

  assertEquals((await same.get(`/auth/outlook?inbox=${INBOX_ID}`)).status, 403, "other provider");
  assertEquals((await same.get("/auth/gmail?inbox=99999999-2222-4333-8444-555555555555")).status, 403, "unknown");
  assertEquals((await same.get("/auth/gmail?inbox=1")).status, 403, "not an id");

  const other = setup({ inbox: { ...inbox, email_address: "someone@example.com" } });
  const attempt = await other.begin(`/auth/gmail?inbox=${INBOX_ID}`);
  const refused = await other.get(attempt.callback, attempt.cookie);
  assertEquals(refused.status, 400);
  assertStringIncludes(await refused.text(), "someone@example.com");
  assertEquals(other.saved.length, 0);
});

Deno.test("grants that cannot work are refused with the reason", async () => {
  const cases: Array<[ConnectProvider, Setup["answers"], string]> = [
    ["gmail", { "https://oauth2.googleapis.com/token": () => Response.json({ ...GOOGLE_TOKENS, scope: "openid email" }) }, "without mailbox access"],
    ["gmail", { "https://gmail.googleapis.com/": () => Response.json({ error: { code: 403 } }, { status: 403 }) }, "Gmail API is enabled"],
    ["gmail", { "https://oauth2.googleapis.com/token": () => Response.json({ ...GOOGLE_TOKENS, refresh_token: undefined }) }, "lasting access"],
    ["outlook", { "https://graph.microsoft.com/": () => new Response(null, { status: 401 }) }, "no Outlook / Exchange Online mailbox"],
    ["outlook", { "https://graph.microsoft.com/": () => new Response(null, { status: 503 }) }, "HTTP 503"],
  ];
  for (const [provider, answers, reason] of cases) {
    const t = setup({ answers });
    const { cookie, callback } = await t.begin(await t.link(provider));
    const response = await t.get(callback, cookie);
    assertEquals(response.status, 400, reason);
    assertStringIncludes(await response.text(), reason);
    assertEquals(t.saved.length, 0, reason);
  }
});

Deno.test("a refusal by the provider is explained, and its text is escaped", async () => {
  const t = setup();
  const errors: Array<[ConnectProvider, string, string]> = [
    ["outlook", "error=consent_required", "Grant admin consent"],
    ["outlook", "error=access_denied&error_description=AADSTS65004", "was cancelled"],
    ["gmail", "error=access_denied", "test users"],
    ["gmail", "error=%3Cscript%3E", "&#60;script&#62;"],
  ];
  for (const [provider, query, expected] of errors) {
    const { cookie, callback } = await t.begin(await t.link(provider));
    const body = await (await t.get(callback.replace("code=the-code", query), cookie)).text();
    assertStringIncludes(body, expected);
    assert(!body.includes("<script>"));
  }
});

Deno.test("a provider without a client is reported as not set up", async () => {
  const t = setup({ config: { ...CONFIG, GMAIL_CLIENT_SECRET: "" } });
  const response = await t.get(await t.link("gmail"));
  assertEquals(response.status, 503);
  assertStringIncludes(await response.text(), "GMAIL_CLIENT_SECRET");
});

Deno.test("the sign-in cookie is out of reach for scripts and plain HTTP", async () => {
  const t = setup();
  const cookie = (await t.get(await t.link("gmail"))).headers.get("set-cookie")!;
  assertMatch(cookie, /; HttpOnly; SameSite=Lax; Secure$/);
});

Deno.test("connect tokens round-trip and reject tampering", async () => {
  const token = await mintConnectToken("outlook", KEY, 1000);
  assertEquals((await verifyConnectToken(token, KEY, 1001))?.provider, "outlook");
  const [payload, signature] = token.split(".");
  const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
  const altered = btoa(JSON.stringify({ ...claims, expiresAt: claims.expiresAt * 2 })).replace(/=+$/, "");
  assertEquals(await verifyConnectToken(`${altered}.${signature}`, KEY, 1001), null);
  assertEquals(await verifyConnectToken(`${token}.x`, KEY, 1001), null);
});
