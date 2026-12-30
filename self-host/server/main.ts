// ============================================================
// Self-host entry point
// ============================================================
// Serves the MCP server from supabase/functions/mcp-server unmodified, plus the
// routes the hosted product keeps elsewhere: the two mailbox sign-ins and the
// upload of attachments. One process and one port, so any reverse proxy in
// front of the server covers them all, and the links the server puts into its
// answers work.
// ============================================================

import { createConnectHandler } from "./connect.ts";
import { createInboxStore } from "./inbox-store.ts";
import { startKeepAlive } from "./keep-alive.ts";
import { createUploads } from "./uploads.ts";

function required(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`${name} must be set (run \`make setup\`).`);
  return value;
}

const env = (name: string) => Deno.env.get(name);
const appUrl = required("APP_URL").replace(/\/+$/, "");
const store = createInboxStore(required("SUPABASE_URL"), required("SUPABASE_SERVICE_ROLE_KEY"));
const connect = createConnectHandler({ appUrl, env, store });
const uploads = createUploads({ appUrl });

// Importing the server would otherwise start its own listener.
(globalThis as Record<string, unknown>).MCP_SERVER_NO_LISTEN = "1";
// Read by the server when it is imported, in place of Supabase Storage.
(globalThis as Record<string, unknown>).MCP_UPLOAD_OBJECTS = uploads.objects;
const { handleRequest } = await import("../../supabase/functions/mcp-server/index.ts");

Deno.serve(async (req) => (await connect(req)) ?? (await uploads.handle(req)) ?? await handleRequest(req));
startKeepAlive(store, env);
