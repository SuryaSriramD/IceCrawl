# Actors

An actor is a ready-made scraper: it takes a JSON input, runs in the background and fills a dataset. The model (actor, run, dataset) follows [Apify's documentation](https://docs.apify.com/actors); the code is IceCrawl's own, runs on your server and needs no Apify account.

```bash
curl -s localhost:3002/v2/actors -H "Authorization: Bearer $KEY"                      # what can run, with input schemas
ID=$(curl -s -X POST localhost:3002/v2/actors/leads/runs -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"queries":["dental clinic Hyderabad","dentist Secunderabad"],"maxLeads":100}' | jq -r .id)
curl -s localhost:3002/v2/actor-runs/$ID -H "Authorization: Bearer $KEY"              # status, itemCount, stats, warning
curl -s "localhost:3002/v2/actor-runs/$ID/items?format=csv" -H "Authorization: Bearer $KEY" -o leads.csv
```

- Routes: `GET /v2/actors`, `POST /v2/actors/{name}/runs` (the body is the input), `GET /v2/actor-runs`, `GET /v2/actor-runs/{id}`, `POST /v2/actor-runs/{id}/abort`, `GET /v2/actor-runs/{id}/items` (`offset`, `limit` up to 1000, `format=json|csv`; a CSV file without `limit` holds every result). A run stores at most 50,000 results.
- Status: `RUNNING`, `SUCCEEDED`, `FAILED`, `ABORTED`. Results are stored as they are found, so they can be read while a run is going and stay after it failed or was aborted.
- Runs, their results and the receipts of their pages are deleted after 30 days. Runs belong to the API key that started them.
- A run still going after `ICECRAWL_JOB_MAX_RUNTIME_HOURS` (6) is failed; its results stay.

## Which actor for what

| Actor | Collects | Main input | Limits |
| --- | --- | --- | --- |
| `leads` | Business contacts from their websites | `queries`, `urls` | See below |
| `linkedin` | Public LinkedIn profiles or company pages found through web search: name, headline, snippet, address | `queries`, `type` (`people`, `companies`) | Up to about 50 per query. LinkedIn itself is never opened: no emails, phones or full profiles. Needs `ICECRAWL_SEARXNG_URL` |
| `referrals` | People by job title at companies you name: name, title, location, LinkedIn address, verified work email | `companies` (domains), `titles`, `location`, `maxPerCompany`, `maxCredits` | **Costs credits**, see below |
| `places` | Google Maps places: category, rating, address, phone, website, position; emails on request | `queries`, `maxPerQuery` (up to 60), `details`, `emails` | About 6 seconds per place, more with `emails`. No review texts |
| `youtube` | Videos of channels, single videos, videos about a topic | `urls`, `queries`, `details` | The latest 30 videos of a channel. No comments or transcripts |
| `products` | All products of a Shopify shop or collection; single product pages of other shops | `urls`, `maxPerUrl` | Shopify lists have no currency; other shops need schema.org data on the page |
| `amazon` | Amazon search results: price, rating, number of ratings | `queries`, `country`, `maxPerQuery` (up to 100) | Amazon may refuse larger runs |
| `app-store` | iPhone and iPad apps, through Apple's search API | `queries`, `country` | 200 per query |
| `play-store` | Android apps by id | `apps`, `country` | No search: Google Play refuses it to bots |
| `web-search` | Web or news results as rows | `queries`, `source` | 100 per query; needs `ICECRAWL_SEARXNG_URL` |
| `github` | Repositories, through GitHub's API | `queries`, `sort` | 1000 per query, ten calls a minute |
| `hacker-news` | Stories, through the public search API | `queries`, `sort` | 1000 per query |

`GET /v2/actors` returns the exact input of each. A failed input becomes a warning and the others go on; a run fails when nothing could be read. A page that no longer looks as expected is an error, never an empty success. When a site blocks a run, the run asks that site nothing more and keeps what it has.

Plan big Google Maps runs: with `emails` a place takes about 17 seconds, so 1000 places take almost 5 hours, and a run is stopped after 6.

Built in without an actor: any website (scrape, crawl, batch), fields from a page (extract), job boards (jobs) and page changes (monitor).

**Not built:** readers for the pages of Instagram, Facebook, TikTok, X, LinkedIn and Reddit (`linkedin` uses search results only). Their robots.txt refuses crawlers on the pages these actors would need, and actors obey it when they read pages. `app-store`, `github` and `hacker-news` call public search APIs instead and follow the rate limits of those; Apple's robots.txt refuses crawlers on the address of its search API, which Apple documents for public use. The sites' own terms apply to the actors above as well, and Google and Amazon restrict automated reading in theirs; keep runs small and check that your use is allowed.

## `referrals`

Finds a few people to ask for a referral. It needs your own Firecrawl API key in `ICECRAWL_FIRECRAWL_API_KEY`, on a team with [Alexandria](https://docs.firecrawl.dev/features/alexandria) turned on; without the key the run fails and nothing is spent.

```bash
curl -s -X POST localhost:3002/v2/actors/referrals/runs -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"companies":["example.com"],"titles":["Backend Engineer","Engineering Manager"],"location":"India","maxPerCompany":3,"maxCredits":60}'
```

- **Cost:** about 8 credits per company searched and 4 per email found (list prices in December 2026); finding nothing is free. A call that could pass `maxCredits` (default 100) is not made. `stats.creditsSpent` shows the total.
- **Data:** the company domains, titles and names are sent to Firecrawl and its providers (RocketReach for people, Enrow for emails). `emailStatus` is `verified`, `not found`, `lookup failed` or `not looked up`. Private mailboxes are left out. Not everyone has an entry, and entries can be out of date.
- **Use:** these are personal data. Write to few people, one by one, say why you write to them, and stop when they ask.

## `leads`

Finds business websites through web search, or takes your list, and collects the public contact details on them.

| Input | |
| --- | --- |
| `queries` | Up to 50 web searches. Needs `ICECRAWL_SEARXNG_URL`. |
| `urls` | Up to 500 websites to read directly. |
| `maxLeads` | Stop after this many (default 50, at most 1000). |
| `maxPagesPerSite` | The start page, then contact and about pages (default 3, at most 5). Reading stops early once an email and a phone number are found. |

Each lead has `name`, `website`, `emails`, `phones`, `linkedin` / `facebook` / `instagram` / `x` / `youtube` when linked, `description`, the `query` that found it, and `sourceUrl` with `receiptId`: the page the contact details came from and its signed receipt.

- **Volume** comes from many queries, not from one: search engines return a few dozen sites per query and slow down when asked too often. Use one query per niche and city.
- Directories and social networks are not read; their search results are skipped. For Google Maps use `places`.
- Queries run one after the other: the sites of a query are read before the next search starts. `stats` counts sites found, visited, without contact details, and unreadable (blocked, refused by robots.txt or broken).
- robots.txt is respected. Blocked, captcha, empty and quarantined pages are never used.
- Phone numbers in running text count only in international form (`+91 ...`); local formats are taken from `tel:` links and schema.org data. Search results can include articles and portals, so check a list before you use it.
- Leads can be personal data. You are responsible for having a legal basis to store them and for the anti-spam rules that apply when you contact them.

## Writing an actor

Add a module like `packages/api/src/actors/places.ts` (name, description, zod input, `run(ctx, input)`) and list it in `packages/api/src/actors/index.ts`. `ctx.push(key, item)` stores a result, `ctx.active()` says whether to go on, and `read.ts` reads pages (`readPage`, `readRaw`, `readApi`) with a pause between requests to the same site. `readPage` uses the browser and the normal trust pipeline and gives a receipt; `readRaw` is a plain download; both obey robots.txt. `readApi` is for documented public APIs and does not read robots.txt. Actors are trusted code: there is no upload of code, because IceCrawl has no sandbox to run it in.

Not included: builds, tasks, schedules, webhooks for runs, key-value stores, request queues, a store and Apify API compatibility.
