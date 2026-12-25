// The inbox rows the sign-in reads and writes. PostgREST through supabase-js,
// the same client the MCP server uses.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { ConnectProvider } from "../cli/connect-link.ts";

/** The one workspace a self-host database is seeded with (db/00-schema.sql). */
const WORKSPACE_ID = "00000000-0000-0000-0000-000000000001";

export interface ConnectedInbox {
  id: string;
  provider: string;
  email_address: string;
}

export interface OutlookTokenColumns {
  oauth_access_token: string | null;
  oauth_refresh_token: string | null;
  oauth_token_expires_at: string | null;
}

/** Tokens are encrypted before they reach this type. */
export interface OAuthInbox extends OutlookTokenColumns {
  provider: ConnectProvider;
  email_address: string;
  oauth_scope: string;
}

export interface InboxStore {
  /** Connected inboxes only; a removed one cannot be reconnected by id. */
  findConnected(id: string): Promise<ConnectedInbox | null>;
  /** Creates the inbox, or takes over the existing row for this address. */
  save(inbox: OAuthInbox): Promise<void>;
  /** Working Outlook inboxes whose access token expired before `expiredBefore`. */
  idleOutlook(expiredBefore: Date): Promise<Array<ConnectedInbox & OutlookTokenColumns>>;
  updateTokens(id: string, columns: Partial<OutlookTokenColumns>): Promise<void>;
  markError(id: string, message: string): Promise<void>;
}

export function createInboxStore(url: string, serviceKey: string): InboxStore {
  const db = createClient(url, serviceKey, { auth: { persistSession: false } });
  const inboxes = () => db.from("inboxes");
  const check = (error: { message: string } | null) => {
    if (error) throw new Error(`inboxes: ${error.message}`);
  };

  return {
    async findConnected(id) {
      const { data, error } = await inboxes()
        .select("id, provider, email_address")
        .eq("workspace_id", WORKSPACE_ID)
        .eq("id", id)
        .is("deleted_at", null)
        .maybeSingle();
      check(error);
      return data;
    },

    async save(inbox) {
      const row = {
        ...inbox,
        // Signing in replaces an app password stored for the same address.
        service: null,
        imap_host: null,
        imap_port: null,
        imap_username: null,
        imap_password: null,
        smtp_host: null,
        smtp_port: null,
        status: "active",
        last_error: null,
        deleted_at: null,
      };
      // Compared here because the unique index is case-sensitive and an address
      // typed into `make provision` may be stored in mixed case.
      const { data, error } = await inboxes().select("id, email_address").eq("workspace_id", WORKSPACE_ID);
      check(error);
      const existing = (data ?? []).find((r: { email_address: string }) =>
        r.email_address.toLowerCase() === inbox.email_address
      );
      const written = existing
        ? await inboxes().update(row).eq("id", existing.id)
        : await inboxes().insert({ workspace_id: WORKSPACE_ID, ...row });
      check(written.error);
    },

    async idleOutlook(expiredBefore) {
      const { data, error } = await inboxes()
        .select("id, provider, email_address, oauth_access_token, oauth_refresh_token, oauth_token_expires_at")
        .eq("workspace_id", WORKSPACE_ID)
        .eq("provider", "outlook")
        .eq("status", "active")
        .is("deleted_at", null)
        .lt("oauth_token_expires_at", expiredBefore.toISOString());
      check(error);
      return data ?? [];
    },

    async updateTokens(id, columns) {
      check((await inboxes().update(columns).eq("id", id)).error);
    },

    async markError(id, message) {
      check((await inboxes().update({ status: "error", last_error: message }).eq("id", id)).error);
    },
  };
}
