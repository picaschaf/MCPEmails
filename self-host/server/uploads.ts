// ============================================================
// /upload: files on their way into an email
// ============================================================
//   PUT /upload/<token>   takes one file; the put_url of `draft` 'upload_link'
//   GET /upload           the page_url, for people without a shell
//
// The hosted product keeps these files in Supabase Storage, which this stack
// does not have. Here they stay in the memory of this process until the slot
// expires, so nothing is written to disk; a restart drops them, and the client
// asks for a new link. The slots themselves are rows in the database, see
// supabase/functions/mcp-server/attachment-uploads.ts.
//
// The token is the only proof an upload needs. Whoever has an API key gets one
// per file, and it can write that file once and read nothing.
//
// Refusals avoid 401 and 403: ban lists in front of a server count those, and
// an expired link is no attack.
// ============================================================

import {
  UPLOAD_MAX_BYTES,
  UPLOAD_SLOT_TTL_MS,
  type UploadStore,
} from "../../supabase/functions/mcp-server/attachment-uploads.ts";
import { randomToken } from "../cli/connect-link.ts";
import { htmlPage } from "./page.ts";

/** All files held at once. */
export const UPLOADS_TOTAL_MAX_BYTES = 16 * UPLOAD_MAX_BYTES;

const ROUTE = /^\/upload(?:\/([A-Za-z0-9_-]+))?\/?$/;

interface Slot {
  path: string;
  expiresAt: number;
  /** Set once the file has arrived completely. */
  bytes: Uint8Array | null;
  /** Bytes this slot occupies, also while the file is still arriving. */
  held: number;
  receiving: boolean;
}

/** The part of the upload store that holds the files. */
export type UploadObjects = Pick<UploadStore, "signUpload" | "download" | "objectSize" | "removeObjects">;

export interface UploadDeps {
  /** Public origin of this server, without a trailing slash. */
  appUrl: string;
  now?: () => number;
}

class Refusal extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const megabytes = (bytes: number) => `${Math.floor(bytes / (1024 * 1024))} MB`;

export function createUploads(deps: UploadDeps): {
  objects: UploadObjects;
  /** Answers the upload routes; returns null for every other path. */
  handle: (req: Request) => Promise<Response | null>;
} {
  const now = deps.now ?? Date.now;
  const slots = new Map<string, Slot>();

  function dropExpired(): void {
    for (const [token, slot] of slots) if (slot.expiresAt <= now()) slots.delete(token);
  }

  function stored(path: string): Uint8Array | null {
    dropExpired();
    for (const slot of slots.values()) if (slot.path === path && slot.bytes) return slot.bytes;
    return null;
  }

  const objects: UploadObjects = {
    signUpload(path) {
      dropExpired();
      const token = randomToken();
      slots.set(token, { path, expiresAt: now() + UPLOAD_SLOT_TTL_MS, bytes: null, held: 0, receiving: false });
      return Promise.resolve(`${deps.appUrl}/upload/${token}`);
    },
    download: (path) => Promise.resolve(stored(path)),
    objectSize: (path) => Promise.resolve(stored(path)?.length ?? null),
    removeObjects(paths) {
      for (const [token, slot] of slots) if (paths.includes(slot.path)) slots.delete(token);
      return Promise.resolve();
    },
  };

  /** Makes room for `bytes` in the slot, or refuses. */
  function reserve(slot: Slot, bytes: number): void {
    if (bytes > UPLOAD_MAX_BYTES) {
      throw new Refusal(413, `The file is over ${megabytes(UPLOAD_MAX_BYTES)}, the limit for one email.`);
    }
    let others = 0;
    for (const other of slots.values()) if (other !== slot) others += other.held;
    if (others + bytes > UPLOADS_TOTAL_MAX_BYTES) {
      throw new Refusal(507, "The server holds too many uploaded files right now. Try again in two hours at the latest.");
    }
    slot.held = bytes;
  }

  async function receive(slot: Slot, req: Request): Promise<number> {
    if (slot.bytes || slot.receiving) {
      throw new Refusal(409, "This upload link has already been used. Create a new one with 'upload_link'.");
    }
    slot.receiving = true;
    try {
      // Refuses a file that is too large before it is transferred.
      reserve(slot, Number(req.headers.get("content-length")) || 0);
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for await (const chunk of req.body ?? []) {
          size += chunk.length;
          if (size > slot.held) reserve(slot, size);
          chunks.push(chunk);
        }
      } catch (err) {
        throw err instanceof Refusal ? err : new Refusal(400, "The upload broke off. Send the file again.");
      }
      if (size === 0) throw new Refusal(400, "The file is empty.");
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      slot.bytes = bytes;
      return size;
    } finally {
      slot.receiving = false;
      slot.held = slot.bytes?.length ?? 0;
    }
  }

  return {
    objects,
    async handle(req) {
      dropExpired();
      const route = ROUTE.exec(new URL(req.url).pathname);
      if (!route) return null;
      const token = route[1];
      const allowed = token ? "PUT" : "GET";
      if (req.method !== allowed) return new Response(null, { status: 405, headers: { Allow: allowed } });
      if (!token) return htmlPage(200, UPLOAD_PAGE);
      try {
        const slot = slots.get(token);
        if (!slot) {
          throw new Refusal(404, "This upload link is unknown or has expired. Create a new one with 'upload_link'.");
        }
        return answer(200, { uploaded: true, size_bytes: await receive(slot, req) });
      } catch (err) {
        if (!(err instanceof Refusal)) throw err;
        await req.body?.cancel().catch(() => {});
        return answer(err.status, { uploaded: false, error: err.message });
      }
    },
  };
}

function answer(status: number, body: Record<string, unknown>): Response {
  return new Response(`${JSON.stringify(body)}\n`, {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

// The fragment comes from uploadPageUrl() in attachment-uploads.ts: t is the
// put_url (base64url), n the filename, e the expiry. Browsers never send it to
// the server. The page accepts only an upload address on this very server, so
// that a crafted link cannot make it send a file elsewhere.
const UPLOAD_PAGE = {
  title: "Upload a file for your email",
  body: `<p id="asked" hidden></p>
<p><input type="file" id="file" aria-label="File to upload" aria-describedby="status" disabled></p>
<p id="status" role="status">This page needs JavaScript.</p>`,
  script: `
const input = document.getElementById("file");
const say = (text) => { document.getElementById("status").textContent = text; };
const params = new URLSearchParams(location.hash.slice(1));
let target = null;
try {
  const url = new URL(atob(params.get("t").replace(/-/g, "+").replace(/_/g, "/")));
  if (url.origin === location.origin && url.pathname.startsWith("/upload/")) target = url.href;
} catch { /* Not one of our links. */ }

if (!target) {
  say("This upload link is incomplete. Open the whole link from your chat, or ask your assistant for a new one.");
} else if (Date.parse(params.get("e")) <= Date.now()) {
  say("This upload link has expired. Ask your assistant for a new one.");
} else {
  const asked = document.getElementById("asked");
  asked.textContent = "Your assistant asked for: " + params.get("n");
  asked.hidden = false;
  input.disabled = false;
  say("This link takes one file and works for two hours.");
}

input.addEventListener("change", async () => {
  const file = input.files[0];
  if (!file) return;
  input.disabled = true;
  say("Uploading…");
  try {
    const response = await fetch(target, { method: "PUT", body: file });
    if (response.ok) {
      say("File uploaded. Go back to your chat and say that the file is uploaded.");
      return;
    }
    if (response.status === 404 || response.status === 409) {
      say("This upload link has expired or has already been used. Ask your assistant for a new one.");
      return;
    }
    say((await response.json()).error);
  } catch {
    say("The upload did not finish. Check your connection and choose the file again.");
  }
  input.value = "";
  input.disabled = false;
});
addEventListener("hashchange", () => location.reload());
`,
};
