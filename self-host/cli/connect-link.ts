// ============================================================
// Signed links that start a Google or Microsoft mailbox sign-in
// ============================================================
// The sign-in routes are reachable by anyone who can reach the server, so a
// new mailbox may only be connected through a link the operator printed with
// `make connect`. Without that check a stranger could attach their own mailbox
// and feed its contents to your MCP client.
//
// The link carries `base64url(claims).base64url(HMAC-SHA256)`. The signing key
// is derived from ENCRYPTION_KEY, which the CLI and the server already share,
// so there is nothing extra to configure and nothing to store.
//
// This file lives next to the CLI and imports nothing: `make setup` mounts only
// this folder.
// ============================================================

export const CONNECT_PROVIDERS = ["gmail", "outlook"] as const;
export type ConnectProvider = (typeof CONNECT_PROVIDERS)[number];

export const CONNECT_LINK_TTL_MS = 15 * 60 * 1000;

const KEY_PURPOSE = "mcpemails-selfhost/connect-link/v1";

export interface ConnectLinkClaims {
  provider: ConnectProvider;
  /** Unix time in milliseconds. */
  expiresAt: number;
  /** Lets the server refuse a link that already connected a mailbox. */
  nonce: string;
}

export function isConnectProvider(value: unknown): value is ConnectProvider {
  return CONNECT_PROVIDERS.includes(value as ConnectProvider);
}

export function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string) {
  return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

/** A random URL-safe token with 256 bits of entropy. */
export function randomToken(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

async function signingKey(encryptionKeyHex: string): Promise<CryptoKey> {
  if (!/^[0-9a-f]{64}$/i.test(encryptionKeyHex)) {
    throw new Error("ENCRYPTION_KEY must be a 64-character hex string (32 bytes).");
  }
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const root = Uint8Array.from(encryptionKeyHex.match(/../g)!, (byte) => parseInt(byte, 16));
  const rootKey = await crypto.subtle.importKey("raw", root, algorithm, false, ["sign"]);
  const derived = await crypto.subtle.sign("HMAC", rootKey, new TextEncoder().encode(KEY_PURPOSE));
  return await crypto.subtle.importKey("raw", derived, algorithm, false, ["sign", "verify"]);
}

export async function mintConnectToken(
  provider: ConnectProvider,
  encryptionKeyHex: string,
  now = Date.now(),
): Promise<string> {
  const claims: ConnectLinkClaims = { provider, expiresAt: now + CONNECT_LINK_TTL_MS, nonce: randomToken() };
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign(
    "HMAC",
    await signingKey(encryptionKeyHex),
    new TextEncoder().encode(payload),
  );
  return `${payload}.${toBase64Url(new Uint8Array(signature))}`;
}

/** The claims of a genuine, unexpired link, or null. */
export async function verifyConnectToken(
  token: string,
  encryptionKeyHex: string,
  now = Date.now(),
): Promise<ConnectLinkClaims | null> {
  const key = await signingKey(encryptionKeyHex);
  try {
    const [payload, signature, extra] = token.split(".");
    if (!payload || !signature || extra !== undefined) return null;
    const genuine = await crypto.subtle.verify(
      "HMAC",
      key,
      fromBase64Url(signature),
      new TextEncoder().encode(payload),
    );
    if (!genuine) return null;
    const claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as ConnectLinkClaims;
    return isConnectProvider(claims.provider) && claims.expiresAt > now ? claims : null;
  } catch {
    // Not base64url or not JSON: not one of our links.
    return null;
  }
}
