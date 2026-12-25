// ============================================================
// Google and Microsoft, as seen by the self-host sign-in
// ============================================================
// Scopes, consent-error handling and mailbox probing come from the hosted web
// app's pure helpers, and the Microsoft authority from the MCP server, so a
// token issued here is the token the server knows how to refresh.
// ============================================================

import { GMAIL_SCOPES, grantedGmailScope } from "../../apps/web/src/lib/oauth/gmail-grant.ts";
import {
  classifyMicrosoftAuthError,
  classifyOutlookProbe,
  OUTLOOK_SCOPES,
  selectOutlookEmail,
  settleOutlookProbe,
} from "../../apps/web/src/lib/email-providers/outlook-oauth.ts";
import {
  OUTLOOK_NO_MAILBOX_MESSAGE,
  outlookAuthority,
  outlookTokenUrl,
} from "../../supabase/functions/mcp-server/outlook-graph.ts";
import type { ConnectProvider } from "../cli/connect-link.ts";

export type Env = (name: string) => string | undefined;

/** A sign-in that cannot be completed. The message is shown in the browser. */
export class ConnectError extends Error {}

export interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  id_token?: string;
}

/** Which mailbox the tokens open, established with the provider itself. */
export interface MailboxGrant {
  email: string;
  scope: string;
}

export interface MailProvider {
  label: string;
  clientIdVar: string;
  clientSecretVar: string;
  authorizeUrl(env: Env): string;
  tokenUrl(env: Env): string;
  /** `loginHint` is the address of the inbox being reconnected, if any. */
  authorizeParams(loginHint: string | null): Record<string, string>;
  /** What an `error` on the callback URL means for the person signing in. */
  explainError(error: string, description: string | null): string;
  readGrant(tokens: TokenResponse & { access_token: string }, fetcher: typeof fetch): Promise<MailboxGrant>;
}

async function errorBody(response: Response): Promise<Record<string, unknown>> {
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  return body?.error && typeof body.error === "object" ? body.error as Record<string, unknown> : {};
}

/** Safe without a signature check: the token came straight from the token endpoint over TLS. */
function idTokenClaims(idToken: string | undefined): Record<string, unknown> {
  try {
    const payload = idToken!.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return {};
  }
}

const google: MailProvider = {
  label: "Google",
  clientIdVar: "GMAIL_CLIENT_ID",
  clientSecretVar: "GMAIL_CLIENT_SECRET",
  authorizeUrl: () => "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: () => "https://oauth2.googleapis.com/token",
  authorizeParams: (loginHint) => ({
    scope: GMAIL_SCOPES.join(" "),
    // Google returns a refresh token only for offline access with consent.
    access_type: "offline",
    ...(loginHint ? { prompt: "consent", login_hint: loginHint } : { prompt: "select_account consent" }),
  }),
  explainError: (error) =>
    error === "access_denied"
      ? "Google did not grant access. Either the sign-in was cancelled, or the Google Cloud app is still in testing and this account is not one of its test users."
      : `Google refused the sign-in (${error}).`,
  async readGrant(tokens, fetcher) {
    let scope: string;
    try {
      scope = grantedGmailScope(tokens.scope);
    } catch {
      throw new ConnectError("Google signed you in without mailbox access. Start again and leave the Gmail permission ticked.");
    }
    // The profile names the mailbox the token opens, and fails here rather than
    // on the first tool call when the Gmail API is switched off.
    const response = await fetcher("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (response.status === 403) {
      await response.body?.cancel();
      throw new ConnectError(
        "Google signed you in but refused access to the mailbox. Check that the Gmail API is enabled in your Google Cloud project and that Gmail is switched on for this account.",
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new ConnectError(`Gmail could not be reached (HTTP ${response.status}). Try again in a moment.`);
    }
    const profile = await response.json() as { emailAddress?: string };
    if (!profile.emailAddress) throw new ConnectError("Gmail did not report an address for this account.");
    return { email: profile.emailAddress.toLowerCase(), scope };
  },
};

const microsoft: MailProvider = {
  label: "Microsoft",
  clientIdVar: "OUTLOOK_CLIENT_ID",
  clientSecretVar: "OUTLOOK_CLIENT_SECRET",
  authorizeUrl: (env) =>
    `https://login.microsoftonline.com/${outlookAuthority(env("OUTLOOK_TENANT_ID"))}/oauth2/v2.0/authorize`,
  tokenUrl: (env) => outlookTokenUrl(env("OUTLOOK_TENANT_ID")),
  authorizeParams: (loginHint) => ({
    scope: OUTLOOK_SCOPES.join(" "),
    response_mode: "query",
    // Never prompt=consent: in an organisation where an admin has approved the
    // app, it asks each person again for something only the admin can grant.
    ...(loginHint ? { login_hint: loginHint } : { prompt: "select_account" }),
  }),
  explainError(error, description) {
    switch (classifyMicrosoftAuthError(error, description)) {
      case "admin_consent_required":
        return "Your Microsoft 365 organisation only lets an administrator approve mail access. In the Entra admin center, open the app registration, choose API permissions, select “Grant admin consent”, then start again.";
      case "cancelled":
        return "The Microsoft sign-in was cancelled.";
      default:
        return `Microsoft refused the sign-in (${error}).`;
    }
  },
  async readGrant(tokens, fetcher) {
    const email = selectOutlookEmail(idTokenClaims(tokens.id_token));
    if (!email) throw new ConnectError("Microsoft did not report a mail address for this account.");
    const response = await fetcher("https://graph.microsoft.com/v1.0/me/mailFolders/inbox?$select=id", {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    const code = response.ok ? null : (await errorBody(response)).code;
    const probe = settleOutlookProbe(
      classifyOutlookProbe(response.status, typeof code === "string" ? code : null),
      true,
    );
    if (probe === "no_mailbox") throw new ConnectError(OUTLOOK_NO_MAILBOX_MESSAGE);
    if (probe === "forbidden") {
      throw new ConnectError("Microsoft signed you in, but a policy of your organisation blocks access to this mailbox.");
    }
    if (probe !== "ok") {
      throw new ConnectError(`Microsoft Graph could not be reached (HTTP ${response.status}). Try again in a moment.`);
    }
    return { email, scope: tokens.scope || OUTLOOK_SCOPES.join(" ") };
  },
};

export const MAIL_PROVIDERS: Record<ConnectProvider, MailProvider> = { gmail: google, outlook: microsoft };

/** The client registered for `provider`, or null when the operator has not set one up. */
export function providerClient(provider: MailProvider, env: Env): { id: string; secret: string } | null {
  const id = env(provider.clientIdVar)?.trim();
  const secret = env(provider.clientSecretVar)?.trim();
  return id && secret ? { id, secret } : null;
}
