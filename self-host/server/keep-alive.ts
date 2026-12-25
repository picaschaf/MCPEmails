// ============================================================
// Keeps unused Outlook inboxes signed in
// ============================================================
// Microsoft drops a refresh token that has not been used for 90 days. The MCP
// server refreshes whenever a tool touches an inbox, so only one that nobody
// asks about is at risk. The hosted product covers this with a cron job
// (supabase/functions/outlook-token-refresh); here a daily pass is enough.
//
// The refresh itself is the MCP server's own, running in the same process, so
// a tool call and this pass share one refresh per inbox instead of racing.
// ============================================================

import { freshOutlookAccessToken } from "../../supabase/functions/mcp-server/outlook-graph.ts";
import { decryptStoredToken, encryptForStorage } from "../../supabase/functions/mcp-server/storage-crypto.ts";
import type { InboxStore } from "./inbox-store.ts";
import type { Env } from "./providers.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const IDLE_MS = 7 * DAY_MS;

export async function refreshIdleOutlookInboxes(store: InboxStore, env: Env, now = Date.now): Promise<void> {
  if (!env("OUTLOOK_CLIENT_ID") || !env("OUTLOOK_CLIENT_SECRET")) return;
  for (const inbox of await store.idleOutlook(new Date(now() - IDLE_MS))) {
    try {
      await freshOutlookAccessToken(inbox, {
        clientId: env("OUTLOOK_CLIENT_ID"),
        clientSecret: env("OUTLOOK_CLIENT_SECRET"),
        tenantId: env("OUTLOOK_TENANT_ID"),
        refreshThresholdMs: 0,
        decrypt: decryptStoredToken,
        encrypt: encryptForStorage,
        persist: (id, columns) => store.updateTokens(id, columns),
        markRevoked: (id) => store.markError(id, "Outlook refresh token revoked — user must reconnect."),
        now,
        log: (event, detail) => console.warn(`[keep-alive] ${event}`, detail),
      });
    } catch (err) {
      // One inbox must not stop the others; a revoked one is marked by now.
      console.warn(`[keep-alive] inbox ${inbox.id}:`, err instanceof Error ? err.message : err);
    }
  }
}

export function startKeepAlive(store: InboxStore, env: Env): void {
  const run = () =>
    refreshIdleOutlookInboxes(store, env).catch((err) =>
      console.warn("[keep-alive] skipped:", err instanceof Error ? err.message : err)
    );
  // Not at once: on a cold start PostgREST may still be connecting.
  setTimeout(run, 60_000);
  setInterval(run, DAY_MS);
}
