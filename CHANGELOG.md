# Changelog

All notable changes to IceCrawl. The project follows semantic versioning once 1.0 is released; until then minor versions may change behaviour.

## Unreleased

- Closed jobs: "Job not found", "This job isn't available", a "page you are looking for doesn't exist" notice near the top of a long page, and Internshala's `job_detail_invalid_page` link are `soft_404`.
- Job search: places match on whole words, so `India` no longer matches "Indiana". `boardsRead` no longer counts a careers page that led to a board already read.
- MCP: batch and crawl status show each page's links when the `links` format was asked for (pages asked for links only looked empty).
- The hint after a blocked or captcha scrape no longer tells an install that already runs on a home connection to move there, and suggests the browser engine only when it was not tried.
- Jobs: careers pages that link out are followed to the real job site: a jobs subdomain (jobs.acme.com), a hosted job site, or a link whose text says "open positions", "view jobs" and similar, two links deep and at most six pages per entry. A page built by scripts is read again with the browser engine when there is one.
- Jobs: Keka (`<company>.keka.com/careers`), Darwinbox (`<tenant>.darwinbox.in/ms/candidatev2/<companyId>/careers`) and Zoho Recruit (`<portal>.zohorecruit.<domain>`) are read from their public lists, with shorthands `keka:`, `darwinbox:` and `zohorecruit:`.
- Jobs: SmartRecruiters boards are read past the first 100 jobs, and a location filter that names a country (or an Indian city) is sent to its API as `country`.
- Job search: two entries for the same board are read once, a job listed on two boards is returned once, and the answer has `boards` (jobs read and matched per board) and a warning naming the boards where no job list was found. Ashby names with a dot (`ashby:abnormal.ai`) are accepted.
- `maxYears` also reads the years a job title asks for ("Backend Engineer (Experience : 4-8 yrs)", "SDE II | 3+ years"), before the description.
- Job search takes a company name, suggests the right board after a 404, keeps the job type in compact rows and matches it regardless of spaces and hyphens.
- `maxYears` reads the experience asked rather than the smallest number of years anywhere in the text, and now works for Lever requirement lists and schema.org pages.
- A Cloudflare bot check (seen on Workday) is reported as such instead of being retried as a rate limit.
- Search: news results get their date; with `tbs`, results dated before the window are dropped and undated ones are listed last with a warning.
- Batch status shows at least 6000 characters per page and pages through the rest.
- Closed jobs: a `not_found=true` redirect, a job address that ends on a job search or list without its id, and "No Longer Accepting Applications" run together with the next word are `soft_404`. A list of jobs is only called expired when every `validThrough` on it has passed, and another engine can no longer overrule a page that says the job is closed.
- `onlyMainContent` drops promotional strips above the page heading. Converter version 5: receipts made with version 4 report their replay as skipped.
- Prompt-injection scan: logos from public logo hosts (such as `img.logo.dev`) with their public key in the address are no longer findings. Scanner version 2.
- Job search: later pages (`offset`) come from the first call's list, kept for 30 minutes, so a board that times out in between cannot shift them.
- Batches: every link ends up as a page or in `/errors`, including invalid links, links a crashed worker lost and links left by a cancelled batch; a page delivered twice counts once (migration 010). When a worker starts, batches and crawls with nothing left in the queue are finished instead of staying `scraping`.
- Timeouts: `timeout` covers the whole scrape, including the wait for a free browser and every engine tried. The SDK gives up after 30 seconds on starting or cancelling a crawl or batch, 60 seconds on its status, 15 seconds after a scrape's own `timeout` (not for `json` and `summary`, where a model runs afterwards), and 200 seconds on job searches, `map` and `search`.
- `scripts/watchdog.ps1` (Windows) restarts the API and worker containers or the MCP task when they stop answering on this PC. undici 6.29.2 fixes a crash of the whole API process.

- Actors: `GET /v2/actors`, `POST /v2/actors/{name}/runs`, `/v2/actor-runs` with status, abort and a dataset per run (JSON or CSV, kept 30 days). Twelve actors: `leads` (public business contacts from web searches or a list of sites), `linkedin` (public profiles and companies found through web search), `referrals` (people at named companies with work emails, through a paid Firecrawl key in `ICECRAWL_FIRECRAWL_API_KEY`), `places` (Google Maps), `youtube`, `products`, `amazon`, `app-store`, `play-store`, `web-search`, `github` and `hacker-news`. SDK `runActor()` / `getActorItems()`, MCP `list_actors`, `run_actor`, `check_actor_run`, `abort_actor_run`. See docs/actors.md.

- Jobs: `POST /v2/jobs/search` (SDK `searchJobs()`, MCP `icecrawl_search_jobs`) reads up to 25 company boards at once and returns one list filtered by words, location and remote. `/v2/jobs` now also finds a board address inside a page's scripts and follows up to three careers pages of the same site.

- A scrape refused as `blocked` or `captcha` now says what to try next: run IceCrawl on your own connection with the browser engine, or use your own proxies.

- Jobs: `POST /v2/jobs` (SDK `jobs()`, MCP `icecrawl_jobs`) lists the open jobs of a company careers page as clean records. Greenhouse, Lever, Ashby, Workday, SmartRecruiters and Recruitee boards are read from their public APIs; any other page gives its embedded schema.org `JobPosting` data, and a page that links to one of those boards is followed there. `scrape` also takes a `jobs` format. A page that is an empty JavaScript app shell now carries a warning when the browser engine is off.

- Dashboard: an **API keys** page to generate, list and revoke API keys (`/admin/keys`), guarded by a separate admin token (`ICECRAWL_ADMIN_TOKEN`; off when unset). A new key is shown once with the Claude and Codex settings. The Render blueprint generates the admin token, so no shell or local database access is needed to make the first key.

- Hosting without a persistent disk: `ICECRAWL_SIGNING_KEY` and `ICECRAWL_WEBHOOK_SECRET` can be given directly, the Docker image can be built without the browser (`ICECRAWL_INSTALL_BROWSER=false`), and a `render.yaml` blueprint with docs/render.md describes a free-tier Render setup without the browser engine.

- Main content (`onlyMainContent`, the default) no longer uses a reading-mode algorithm that dropped lists, tags and table rows. It now scopes to the page's `<main>` or its only substantial `<article>` (else the whole body) and removes navigation, banners, footers, sidebars, consent notices and hidden elements. Pages that are not articles come out complete; pages with a lot of link furniture inside the content (for example Wikipedia) are longer than before. Converter version 4: receipts made with version 3 report their replay as skipped. `@mozilla/readability` is no longer a dependency.
- A sign-in page with a footer is now a `login_wall`, and tables used for layout keep their cells apart.
- A side-by-side test against Firecrawl is in docs/firecrawl-comparison.md.

- Documents are converted in a worker thread with a time and memory limit, so a hostile file cannot stall the server; PDF and XML parts are bounded. Receipt replay in the CLI and SDK still converts in-process.
- Session browsers cannot reach their own debugging port through the egress proxy.
- Fixes found by running the Docker stack: an empty `ICECRAWL_INJECTION` (what compose passes for an unset setting) no longer stops the server from starting, compose forwards the model, proxy, monitor and interact settings to the worker as well, and the published `sdk`, `mcp` and `cli` packages declare the document libraries they need (the pack smoke test failed in CI without them).

- Dashboard at `/dashboard/`: overview, playground, jobs, receipts (in-browser signature and snapshot checks), monitors with diffs. No build step; strict content security policy; `ICECRAWL_DASHBOARD=false` turns it off. Stored snapshots are now served with `Content-Security-Policy: sandbox`. See docs/dashboard.md.

- Index: `POST /v2/index/search` (full-text search over your stored scrapes, latest copy of each URL, with receipts) and `GET /v2/index/providers`; operator-defined HTTP data providers via `ICECRAWL_PROVIDERS_FILE`. SDK `searchIndex()`, MCP `search_index`. See docs/index.md.

- Monitors: `/v2/monitor` CRUD, runs, checks and per-page change reports with diffs, cron schedules, webhooks. Blocked pages are errors, never changes. See docs/monitor.md.

- MCP: `agent`, `check_agent_status` and `list_interact_sessions` tools (14 in total). Code execution in interact sessions is deliberately not exposed.

- Agent: `POST/GET /v2/agent`, `GET/DELETE /v2/agent/{id}`, trace and snapshots. A search/read/answer loop on your own model, with every page read through the trust pipeline. SDK `agent()`. See docs/agent.md.

- Interact sessions: `POST/GET /v2/interact`, `POST /v2/interact/{id}/execute`, `DELETE /v2/interact/{id}`, `POST/DELETE /v2/scrape/{id}/interact`. Node code against a persistent browser; off by default (`ICECRAWL_INTERACT_CODE`), not a sandbox. See docs/interact.md.

- `POST /v2/parse` and `GET /v2/parse/formats`: pdf, docx, xlsx, pptx, odt, ods, odp, epub, rtf, csv, html and txt to markdown with a receipt; the same converters read documents behind URLs. SDK `parse()` / `getParseFormats()`.
- Operator proxy pools (`ICECRAWL_PROXIES_ENHANCED`, `ICECRAWL_PROXIES_STEALTH`), `proxy: enhanced | stealth`, and `proxy: auto` escalation on blocked or captcha verdicts; receipts record the proxy tier. Per-host pacing for proxied traffic. See docs/stealth.md.
- Converter 3: HTML tables become markdown tables (receipts made with converter 2 report replay as skipped).
- `verifyReceipt`, `renderBody` and `replayMarkdown` are now async.

## 0.1.0

First release. Everything below ships in this version.

**API (Firecrawl v2 compatible)**
- `POST /v2/scrape` with markdown, html, rawHtml, links, screenshot, json and summary formats, browser actions, mobile emulation and `waitFor`; `GET /v2/scrape/{id}`.
- `POST /v2/map`, `POST /v2/crawl` (+ status, errors, active, cancel), `POST /v2/batch/scrape` (+ status, errors, cancel), signed webhooks, robots.txt (RFC 9309), sitemap seeding, de-duplication.
- `POST /v2/search` (SearXNG, optional result scraping) and `POST /v2/extract` with `GET /v2/extract/{id}` (language model of your choice, JSON-Schema validation, grounding check).
- `GET /v2/team/*` usage endpoints (metering only; no billing).
- Bearer API keys (stored hashed), per-key rate limiting (optional), `/health` and `/ready`.

**Trust**
- Every scrape gets a verdict (ok, blocked, login_wall, captcha, empty, soft_404, truncated, uncertain, error); only `ok` is returned as content.
- Signed provenance receipts (Ed25519 over RFC 8785 canonical JSON), content-addressed snapshots, `icecrawl verify` replays the converter and the injection scanner.
- Prompt-injection scanner with `flag` and `quarantine` modes; search snippets are screened too.
- SSRF guard (DNS-rebinding safe, applied to the browser through an egress proxy).
- Extraction results carry a grounding report: which extracted values occur in the source pages.

**Integrations**
- `@icecrawl/mcp`: MCP server (stdio and streamable HTTP) with 11 tools; page-derived text is always inside untrusted-content markers and failures never contain page text.
- `@icecrawl/sdk`: typed client plus `@icecrawl/sdk/verify` for receipt verification.
- `@icecrawl/cli`: `icecrawl verify`.

**Quality gates**
- Labelled verdict and injection-scan benchmark (`pnpm bench:verdicts`).
- Responses validated against Firecrawl's published OpenAPI; the official `@mendable/firecrawl-js` and `firecrawl-py` SDKs run against the server.
- Packaging smoke test: the built tarballs are installed in an empty project and used.

**Known limits**
- Extracted data is not covered by the receipt signature (only the source pages are).
- The verdict classifier is rule-based and the benchmark corpus is synthetic: it guards against regressions, it does not measure accuracy on the real web. Known gaps are listed by the benchmark.
- No billing, plans or credit charging by design. Parse, stealth/proxy pools, interact, agent, monitor, indexes and the dashboard are planned (see the roadmap in `docs/superpowers/specs/`).
- Snapshots are not deleted when jobs expire.
