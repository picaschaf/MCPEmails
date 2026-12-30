import { assert, assertEquals, assertMatch, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  UPLOAD_MAX_BYTES,
  UPLOAD_SLOT_TTL_MS,
  type UploadSlotRow,
} from "../../supabase/functions/mcp-server/attachment-uploads.ts";
import { encryptForStorage } from "../../supabase/functions/mcp-server/storage-crypto.ts";
import { createUploads, UPLOADS_TOTAL_MAX_BYTES } from "./uploads.ts";

const APP_URL = "https://mcp.example.com";

function setup() {
  const clock = { now: Date.UTC(2026, 0, 1) };
  const uploads = createUploads({ appUrl: APP_URL, now: () => clock.now });
  const send = async (url: string, init: RequestInit = {}) => {
    const response = await uploads.handle(new Request(url, { method: "PUT", ...init }));
    assert(response, `no answer for ${url}`);
    return response;
  };
  return { ...uploads, clock, send };
}

Deno.test("an uploaded file can be read back until it is removed", async () => {
  const { objects, send } = setup();
  const url = await objects.signUpload("workspace/a");
  assertMatch(url, /^https:\/\/mcp\.example\.com\/upload\/[A-Za-z0-9_-]{43}$/);
  assertEquals(await objects.objectSize("workspace/a"), null);

  const response = await send(url, { body: "%PDF-1.7" });
  assertEquals(response.status, 200);
  assertEquals(await response.json(), { uploaded: true, size_bytes: 8 });
  assertEquals(await objects.objectSize("workspace/a"), 8);
  assertEquals(new TextDecoder().decode((await objects.download("workspace/a"))!), "%PDF-1.7");
  assertEquals(await objects.download("workspace/b"), null);

  await objects.removeObjects(["workspace/a"]);
  assertEquals(await objects.download("workspace/a"), null);
  assertEquals((await send(url, { body: "again" })).status, 404);
});

Deno.test("a link takes one file, also when two arrive at once", async () => {
  const { objects, send } = setup();
  const url = await objects.signUpload("workspace/a");
  const answers = await Promise.all([send(url, { body: "first" }), send(url, { body: "second" })]);
  assertEquals(answers.map((r) => r.status), [200, 409]);
  assertEquals((await send(url, { body: "third" })).status, 409);
  assertEquals(new TextDecoder().decode((await objects.download("workspace/a"))!), "first");
});

Deno.test("links and files are gone after two hours", async () => {
  const { objects, send, clock } = setup();
  const used = await objects.signUpload("workspace/used");
  const unused = await objects.signUpload("workspace/unused");
  await send(used, { body: "file" });
  clock.now += UPLOAD_SLOT_TTL_MS;
  assertEquals(await objects.download("workspace/used"), null);
  assertEquals((await send(unused, { body: "late" })).status, 404);
});

Deno.test("a refused or broken upload leaves the link usable", async () => {
  const { objects, send } = setup();
  const url = await objects.signUpload("workspace/a");

  const declared = await send(url, { body: "x", headers: { "content-length": String(UPLOAD_MAX_BYTES + 1) } });
  assertEquals(declared.status, 413);
  // Without a content-length the size shows only while the file arrives.
  const streamed = await send(url, { body: new Blob([new Uint8Array(UPLOAD_MAX_BYTES + 1)]).stream() });
  assertEquals(streamed.status, 413);
  assertStringIncludes((await streamed.json()).error, "15 MB");
  assertEquals((await send(url)).status, 400);
  const broken = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(3));
      controller.error(new Error("connection reset"));
    },
  });
  assertEquals((await send(url, { body: broken })).status, 400);
  assertEquals(await objects.objectSize("workspace/a"), null);

  assertEquals((await send(url, { body: new Uint8Array(UPLOAD_MAX_BYTES) })).status, 200);
});

Deno.test("the files held at once are limited", async () => {
  const { objects, send } = setup();
  const full = new Uint8Array(UPLOAD_MAX_BYTES);
  for (let i = 0; i < UPLOADS_TOTAL_MAX_BYTES / UPLOAD_MAX_BYTES; i++) {
    assertEquals((await send(await objects.signUpload(`workspace/${i}`), { body: full })).status, 200);
  }
  const url = await objects.signUpload("workspace/more");
  assertEquals((await send(url, { body: "x" })).status, 507);
  await objects.removeObjects(["workspace/0"]);
  assertEquals((await send(url, { body: "x" })).status, 200);
});

Deno.test("other methods and paths are not answered with a file or a ban-worthy status", async () => {
  const { objects, handle, send } = setup();
  const url = await objects.signUpload("workspace/a");
  await send(url, { body: "secret" });
  for (const method of ["GET", "POST", "DELETE"]) {
    const response = await handle(new Request(url, { method }));
    assertEquals(response?.status, 405);
    assertEquals(await response!.text(), "");
  }
  assertEquals((await send(`${APP_URL}/upload/unknown`, { body: "x" })).status, 404);
  assertEquals(await handle(new Request(`${APP_URL}/`)), null);
  assertEquals(await handle(new Request(`${APP_URL}/uploads`)), null);
  assertEquals(await handle(new Request(`${APP_URL}/upload/a/b`)), null);
});

Deno.test("the upload page runs its own script only and talks to this server only", async () => {
  const { handle } = setup();
  const response = (await handle(new Request(`${APP_URL}/upload`)))!;
  assertEquals(response.status, 200);
  const policy = response.headers.get("content-security-policy")!;
  const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
  assertStringIncludes(policy, "connect-src 'self'");
  const html = await response.text();
  const script = new RegExp(`<script nonce="${nonce}">([^]*)</script>`).exec(html)?.[1];
  assert(script);
  new Function(script); // Parses.
});

// The whole way through the real server: only the database and Microsoft Graph
// are stand-ins.
Deno.test("a file uploaded through 'upload_link' ends up on the draft", async () => {
  Deno.env.set("ENCRYPTION_KEY", "ab".repeat(32));
  Deno.env.set("APP_URL", APP_URL);
  const uploads = createUploads({ appUrl: APP_URL });
  (globalThis as Record<string, unknown>).MCP_UPLOAD_OBJECTS = uploads.objects;
  const originalFetch = globalThis.fetch;
  const harness = await import("../../supabase/functions/mcp-server/http-harness-fake.ts");
  const databaseFetch = globalThis.fetch;

  const slots: UploadSlotRow[] = [];
  // deno-lint-ignore no-explicit-any
  const drafts: any[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.hostname === "graph.microsoft.com") {
      if (method === "POST" && url.pathname.endsWith("/messages")) {
        drafts.push(JSON.parse(String(init?.body)));
        return Response.json({ id: "draft-1", isDraft: true }, { status: 201 });
      }
      return Response.json({ id: "draft-1", isDraft: true, value: [] });
    }
    if (url.pathname.endsWith("/attachment_uploads")) {
      if (method === "POST") slots.push(JSON.parse(String(init?.body)));
      if (method === "GET") return Response.json(slots.find((s) => url.searchParams.get("id") === `eq.${s.id}`) ?? null);
      return new Response(null, { status: method === "POST" ? 201 : 204 });
    }
    return await databaseFetch(input, init);
  }) as typeof fetch;

  try {
    const base = harness.world();
    const w = harness.world({
      inboxes: [{
        ...base.inboxes[0],
        provider: "outlook",
        service: null,
        signature_enabled: false,
        oauth_access_token: await encryptForStorage("access"),
        oauth_refresh_token: await encryptForStorage("refresh"),
        oauth_token_expires_at: "2099-01-01T00:00:00Z",
        oauth_scope: "Mail.ReadWrite Mail.Send",
      }],
    });
    const draft = async (args: Record<string, unknown>) => {
      const { body } = await harness.run(
        w,
        harness.rpc("tools/call", { name: "draft", arguments: { inbox_id: harness.INBOX, ...args } }),
      );
      return body.result;
    };

    const link = await draft({ action: "upload_link", filename: "plan.pdf", mime_type: "application/pdf" });
    assertEquals(link.isError, undefined, JSON.stringify(link));
    const { put_url, page_url, upload_id } = link.structuredContent;
    assert(page_url.startsWith(`${APP_URL}/upload#`));

    const create = { action: "create", to: ["you@example.com"], subject: "Plan", body: "Attached.", attachments: [{ upload_id }] };
    const early = await draft(create);
    assertEquals(early.isError, true);
    assertStringIncludes(early.content[0].text, "no file has been uploaded yet");
    assertEquals(drafts.length, 0);

    const uploaded = await uploads.handle(new Request(put_url, { method: "PUT", body: "%PDF-1.7" }));
    assertEquals(uploaded?.status, 200);
    const created = await draft(create);
    assertEquals(created.isError, undefined, JSON.stringify(created));
    assertEquals(drafts.length, 1);
    const [file] = drafts[0].attachments;
    assertEquals([file.name, file.contentType, atob(file.contentBytes)], ["plan.pdf", "application/pdf", "%PDF-1.7"]);
  } finally {
    globalThis.fetch = originalFetch;
    delete (globalThis as Record<string, unknown>).MCP_UPLOAD_OBJECTS;
  }
});
