import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { resetOutlookTokenStateForTests } from "../../supabase/functions/mcp-server/outlook-graph.ts";
import { decryptStoredToken, encryptForStorage } from "../../supabase/functions/mcp-server/storage-crypto.ts";
import type { InboxStore } from "./inbox-store.ts";
import { refreshIdleOutlookInboxes } from "./keep-alive.ts";

Deno.env.set("ENCRYPTION_KEY", "ab".repeat(32));
const env = (name: string) => ({ OUTLOOK_CLIENT_ID: "id", OUTLOOK_CLIENT_SECRET: "secret" })[name];

Deno.test("idle Outlook inboxes get a rotated refresh token, a revoked one is marked", async () => {
  resetOutlookTokenStateForTests();
  const now = Date.UTC(2026, 0, 31);
  const updated = new Map<string, string>();
  const errors: string[] = [];
  let askedBefore: Date | undefined;
  const row = async (id: string) => ({
    id,
    provider: "outlook",
    email_address: `${id}@example.com`,
    oauth_access_token: await encryptForStorage("old-access"),
    oauth_refresh_token: await encryptForStorage(`refresh-${id}`),
    oauth_token_expires_at: "2026-01-01T00:00:00.000Z",
  });
  const store: InboxStore = {
    findConnected: () => Promise.resolve(null),
    save: () => Promise.resolve(),
    // The revoked one comes first: it must not stop the other.
    idleOutlook: async (before) => (askedBefore = before, [await row("revoked"), await row("idle")]),
    updateTokens: async (id, columns) => void updated.set(id, await decryptStoredToken(columns.oauth_refresh_token!)),
    markError: (id) => (errors.push(id), Promise.resolve()),
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (_url, init) =>
    Promise.resolve(
      String(init?.body).includes("refresh-revoked")
        ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : Response.json({ access_token: "new-access", refresh_token: "rotated", expires_in: 3600 }),
    );
  try {
    await refreshIdleOutlookInboxes(store, env, () => now);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(askedBefore?.toISOString(), "2026-01-24T00:00:00.000Z");
  assertEquals([...updated], [["idle", "rotated"]]);
  assertEquals(errors, ["revoked"]);
});

Deno.test("nothing is refreshed without a Microsoft client", async () => {
  const store = { idleOutlook: () => Promise.reject(new Error("must not be asked")) } as unknown as InboxStore;
  await refreshIdleOutlookInboxes(store, () => undefined);
});
