# MCPEmails, self-host server image.
#
# Runs the exact same Deno MCP server that powers mcpemails.com
# (supabase/functions/mcp-server), plus the Google and Microsoft mailbox
# sign-in and the provisioning CLI. No build step or bundler: the server is
# plain Deno and talks to PostgREST over HTTP.
#
# Build context is the repo root (see docker-compose.yml) so we can copy both
# the server source and the self-host CLI.
FROM denoland/deno:2.1.4

WORKDIR /app

# The files keep their repository paths, so relative imports between them work
# here and in the tests alike.
COPY supabase/functions/mcp-server/ ./supabase/functions/mcp-server/
# The conversation reader is shared with the web client.
COPY supabase/functions/client-api/errors.ts supabase/functions/client-api/imap-pool.ts supabase/functions/client-api/seam.ts ./supabase/functions/client-api/
COPY supabase/functions/client-api/mail/thread.ts supabase/functions/client-api/mail/thread-key.ts supabase/functions/client-api/mail/roles.ts supabase/functions/client-api/mail/health.ts ./supabase/functions/client-api/mail/
# OAuth scopes and error handling shared with the hosted sign-in.
COPY apps/web/src/lib/oauth/gmail-grant.ts ./apps/web/src/lib/oauth/
COPY apps/web/src/lib/email-providers/outlook-oauth.ts ./apps/web/src/lib/email-providers/
COPY self-host/cli/ ./self-host/cli/
COPY self-host/server/ ./self-host/server/

# Pre-cache remote dependencies (supabase-js, edge-runtime types) at build time
# so startup is offline and fast. Tolerate registry hiccups, Deno re-fetches
# at runtime if needed.
RUN deno cache supabase/functions/mcp-server/index.ts self-host/server/main.ts self-host/cli/mcpe.ts || true

# email_extract's PDF reader (pdf.js via unpdf). mcp-server loads it with a
# dynamic import that `deno cache` above cannot see, and at runtime the deno
# user cannot write the cache, so without this line every PDF returns
# outcome "failed". Keep the version in step with extract/ and index.ts.
RUN deno cache npm:unpdf@2.2.2

# Drop root.
USER deno

EXPOSE 8000

# Deno.serve binds 0.0.0.0:8000 by default.
CMD ["deno", "run", "--allow-net", "--allow-env", "self-host/server/main.ts"]
