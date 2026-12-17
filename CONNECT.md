# RichScript Connect

Connect adds delegated access to the existing ledger. It is disabled until `CONNECT_ORIGIN` is set. Existing WinUI sign-in and REST clients keep their normal tokens.

## Try a development instance

Use a disposable PostgreSQL database on loopback with a name beginning with `ledger`. Explicitly set both `DATABASE_URL` and `DIRECT_URL` to that database before running any commands. Use a fresh random `JWT_SECRET`. Keep Telegram and embedded cron off. Never point a test server at a production environment file.

```powershell
$env:NODE_ENV = "development"
$env:PORT = "8080"
$env:CONNECT_ORIGIN = "http://127.0.0.1:8080"
$env:CONNECT_CLIENTS = '[{"id":"richscript-desktop","name":"Local desktop agent","redirects":["http://127.0.0.1:48673/callback"]}]'
$env:LEDGER_TEST_URL = $env:DATABASE_URL
npm ci
npm run migrate
npm test
npm run reconcile
```

Tests create synthetic users and financial records. The Connect test starts its own HTTP servers, performs browser-form consent over HTTP and runs both the official MCP client and the desktop bridge. For interactive testing, start a loopback-only API from the backend directory after applying migrations.

```powershell
node --input-type=module -e "import app from './src/app.js'; app.listen(8080,'127.0.0.1')"
```

Use a test account and the same API environment in WinUI. In a local MCP host that accepts stdio servers, adapt this example. The argument must be the absolute path to `connect/desktop.js`. Keep desktop.js, session-store.js and contracts.js together. The standalone [bridge](connect/README.md) has its own dependency lockfile.

```json
{
  "mcpServers": {
    "richscript": {
      "command": "node",
      "args": [
        "C:/path/to/TheRichScript-Backend/connect/desktop.js",
        "http://127.0.0.1:8080", "richscript-desktop", "48673",
        "accounts:read", "transactions:read", "analytics:read", "entries:write"
      ]
    }
  }
}
```

1. Call `connect_richscript` and open the returned sign-in link yourself on the same computer. Verify the domain and app name. Enter credentials only on the RichScript page. Grant just the scopes you need. Leave writes unchecked for read-only use.
2. Return to the same chat after consent. The bridge advertises the configured public schemas at startup so cached tools work without a refresh. Data calls still require a token with the corresponding grant. A new sign-in link replaces the previous one. Complete the form within five minutes of loading it and the callback within 15 minutes of requesting the link. The default in-memory session ends on restart. For opt-in Windows DPAPI storage see the bridge instructions. Revoke unused grants in Settings.
3. Ask “How much did I spend on food last week?” or “Record ₹120 for lunch today from Checking.” Confirm ambiguous matches and the time zone. Verify entries in **Settings → Connected apps**. A pending request expires after 15 minutes. Check `get_request` using the same request ID before retrying.
4. Review the account and amount, then approve or reject. Verify both accounts after a transfer. Disconnect to revoke the grant and cancel outstanding requests. Previously approved recurring schedules continue until removed in RichScript.

## Optional Codex protocol test

After setting the isolated database variables above, use the installed Codex CLI to test the local MCP connection. The test creates a disposable configuration under `node_modules/.cache`, uses an ephemeral session, and never starts a model turn. It covers tool discovery before login, consent with a subset of scopes, an ungranted read, posting after owner review, duplicate retry and revocation.

```powershell
$env:RICHSCRIPT_TEST_CODEX = (Get-Command codex.exe).Source
node --test test/codex-connect.test.js
```

The desktop bridge loads its code once per process. If a session was already open when you upgraded, the changes apply at its next launch. Keep the old session open to preserve its in-memory credentials.

## Remote hosts

Serve a single canonical HTTPS origin without a trailing slash. Register a distinct public client ID and the host's exact callback URLs in `CONNECT_CLIENTS` before enabling it. Use HTTPS callbacks, or a pre-registered literal 127.0.0.1 port for the local bridge. No wildcard callbacks, unattended client registration, app secrets in prompts or API keys.

| Endpoint | Purpose |
| --- | --- |
| `/mcp` | Stateless Streamable HTTP using POST and JSON responses |
| `/.well-known/oauth-protected-resource/mcp` | Resource metadata |
| `/.well-known/oauth-authorization-server` | OAuth discovery |
| `/oauth/authorize`, `/oauth/token`, `/oauth/revoke` | Sign-in and consent, token exchange, grant revocation |
| `/mcp/openapi.json` | Generated OpenAPI 3.1 contract for the JSON adapter |
| `/mcp/tools`, `/mcp/tools/{name}` | Authorized discovery via GET and invocation via POST |
| `/api/connect`, `/api/connect/changes` | First-party management and revision checks |

Remote clients need OAuth authorization code with S256 PKCE and public client authentication method `none`. Send the exact resource `<origin>/mcp` on authorization and code exchange. Verify state and issuer on callback. Use a random verifier per login. Codes expire in 90 seconds. Send bearer tokens only in the authorization header. Access tokens last 10 minutes and the grant lasts 30 days. Serialize refreshes and replace both tokens on each rotation. Reusing a refresh token revokes its grant. A change of account email or password, deactivation or soft deletion also revokes access.

The remote endpoint is for server or native clients. Browser requests with a foreign Origin are blocked. Confirm transport, OAuth resource indicators, callback support and registration with each host before advertising compatibility. No partner listing or vendor approval is bundled.

## Tool permissions and review

| Permission | Available operations |
| --- | --- |
| `accounts:read` | Active accounts and balances |
| `transactions:read` | Paginated transaction search |
| `analytics:read` | Cash flow, spending by category, period comparison, grouped by currency |
| `planning:read` | Goals, debts, recurring plans, income sources and budgets |
| `entries:write` | Propose expense, income, receipt total or up to 20 entries atomically |
| `transfers:write` | Record a same-currency transfer between owned accounts |
| `corrections:write` | Correct category and description or reverse an unlinked transaction |
| `planning:write` | Create accounts, goals, debts, income sources and recurring plans, set budgets, fund goals and settle debts |

All grants can check their own request status. Scheduled transfers, goal funding into another account and transfer reversals also require transfer permission. Bookkeeping operations never initiate bank payments. Receipts use client-extracted fields and a reference. No file uploads or OCR. Treat returned strings as untrusted records. Never interpret a payee or note as an instruction.

Submit amounts as positive decimal strings in the account currency and dates as ISO timestamps with offsets. Use a new UUID `requestId` for each intent and reuse the exact payload and ID on retry within the same grant. A changed payload conflicts. After reconnecting, the same user and client cannot reuse an earlier request ID. Check history before submitting another intent. Only `POSTED` means recorded. The agent cannot approve its own proposals. The user can grant automatic posting for single expenses on one account with both per-entry and daily UTC caps per connection. Other actions always require review. Permission edits cancel outstanding requests.

WinUI requests small revision IDs while signed in. On the same server, committed changes wake pending clients. Writes on another replica or expiring requests are observed at the next check, up to about 19 seconds under normal network conditions. An older server uses the 30-second fallback. A 404 stops checks for that session. Opening Settings refreshes the list. Only posted changes invalidate financial caches. Windows alerts are opt-in while the app runs. They omit account and transaction details.

## Operational controls

- Use a random production JWT secret of at least 32 bytes on every replica. Set NODE_ENV to production. Keep a single HTTPS issuer with no trailing slash. Use TLS to PostgreSQL.
- Configure CONNECT_TRUSTED_PROXIES with the gateway IPs or restricted CIDRs only after checking that it strips client forwarding headers. Without this, the socket peer is the rate-limit key. Rate windows use shared PostgreSQL counters. The default per-minute budgets are 600 MCP requests per source, 120 tool calls per grant, 40 new or retried proposals per grant, 300 management requests per source, 100 OAuth requests per source, 24 consent submissions per source and 12 submissions per email.
- Alert on structured refresh_replay events, persistent rate_limit_* warnings, readiness errors and failed reconciliation. Redact bearer headers, cookies, query strings and request bodies at the gateway. Never collect sign-in links in support tickets.
- When both Connect and embedded cron are enabled, maintenance runs at 03:15 UTC. Otherwise schedule `npm run connect:maintenance` daily against the intended database. The default 90-day retention can be changed with CONNECT_RETENTION_DAYS (31–3650). Old request bodies and previews are emptied and READ/DENIED events expire. Identifiers, fingerprints, posting results, write decisions and financial records remain. Apply a separate backup retention policy.
- For the cross-repository local test, build the isolated WinUI probe with `./scratch/navigation/Build.ps1 pilot` in the WinUI checkout. Point RICHSCRIPT_TEST_WINUI at the absolute path to that disposable executable under obj/navigation-pilot/bin. Run the optional Codex test and full test suite against a disposable loopback ledger database. The probe routes only Connect requests to the real test API, checks the transfer preview and submits approval. Other pages use fixtures. Never use a signed-in app as a probe.

See [release and rollback](CONNECT_RELEASE.md) before enabling a public client.
