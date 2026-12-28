# Dashboard

IceCrawl serves a small web dashboard at `/dashboard/` (the root URL redirects there). It is static: you paste an API key, and the page calls the same `/v2` routes as any client. Turn it off with `ICECRAWL_DASHBOARD=false`.

- **Overview:** scrapes and model tokens this month, running jobs, scrapes per month, recent activity, how to create keys.
- **Playground:** scrape (formats, proxy tier), parse a file, search the web or the stored pages, extract, run the agent with its trace. Every result shows the trust panel: verdict, reasons, engine, injection findings, receipt.
- **Jobs:** look up a crawl, batch, extract, agent or actor job by id; recent scrapes with filters.
- **Receipts:** opens a receipt and checks it in your browser: the Ed25519 signature (Web Crypto) and the stored snapshot and screenshot hashes. Replaying the converter and scanner needs the CLI, and the page prints the command.
- **Monitors:** list, create, pause, delete, run now; checks and per-page results with receipt links and coloured diffs.

## Keys and security

- **API keys page.** Set `ICECRAWL_ADMIN_TOKEN` (at least 16 characters) on the server, then open the API keys page, enter the admin token and generate, list and revoke API keys. A new key is shown once, with the settings to paste into Claude or Codex; only its hash is stored. The admin token is a separate secret, not an API key, so a leaked API key cannot make more keys. Wrong tokens are counted per address and ten in a minute lock that address out for a minute. For a server only you can reach (your own computer), `ICECRAWL_ADMIN_OPEN=true` turns the token off: the page opens straight to key management, and the compose file listens on `127.0.0.1` only (`ICECRAWL_BIND` changes that). Never use it on a public server. Without either setting the page says key management is off and `/admin/keys` answers 404; keys can still be made with `pnpm --filter @icecrawl/api keys:create <name>` on the server.
- The key is held in the browser tab's session storage, sent only to the server that served the page, and forgotten when the tab closes.
- Everything from the web (page text, snippets, diffs, monitor names) is drawn as text, never as markup. The page is served with a policy (`default-src 'none'`, scripts, styles, images and connections only from its own origin) so that even a mistake in the code cannot run a script from a scraped page.
- Stored snapshots (`GET /v2/receipts/{id}/snapshot`) are sent with `Content-Security-Policy: sandbox` and `nosniff`, so opening one never runs the page.
- The dashboard has no build step: `packages/dashboard/public` holds plain ES modules and CSS, read into memory when the server starts.

## Not included

User accounts and roles (there is one admin token); live job updates (pages poll); a visual editor for monitor targets other than scrape URLs (create crawl and search targets through the API).
