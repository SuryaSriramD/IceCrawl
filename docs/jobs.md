# Jobs

`POST /v2/jobs` returns the open jobs of a company careers page or job board as plain records, so an agent does not have to read job listings out of page text.

```bash
curl -s localhost:3002/v2/jobs -H "authorization: Bearer $ICECRAWL_API_KEY" -H "content-type: application/json" \
  -d '{"url":"https://boards.greenhouse.io/<company>","limit":50}'
```

The answer is `{ success, data: { source, board?, total, jobs: [...], trust?, warning? } }`. Each job has `title`, and when known `company`, `location`, `remote`, `employmentType`, `salary`, `postedAt`, `description`, `url`, `applyUrl` and `source`.

## How a page is read

1. **A job-board address of a supported system** is read from that system's public API, with no page scraping: Greenhouse (`boards.greenhouse.io`, `job-boards.greenhouse.io`), Lever (`jobs.lever.co`), Ashby (`jobs.ashbyhq.com`), SmartRecruiters (`jobs.smartrecruiters.com`), Recruitee (`<company>.recruitee.com`), Workday (`<tenant>.wdN.myworkdayjobs.com`), Keka (`<company>.keka.com/careers`), Darwinbox (`<tenant>.darwinbox.in/ms/candidatev2/<companyId>/careers`, the company id is needed) and Zoho Recruit (`<portal>.zohorecruit.com`, `.in`, `.eu`, `.com.au`, read from its RSS feed). SmartRecruiters is read 100 jobs at a time to the end of the list. Most company careers pages are one of these.
2. **Any other page** is scraped, and the schema.org `JobPosting` data in it (`application/ld+json`) is returned. Google for Jobs depends on this data, so many career pages and single job pages carry it. This is the `jobs` format of `/v2/scrape` too.
3. **A company page that links to or embeds a supported board** (a "See open roles" button, or a board loaded by a script) is followed to that board. If the page itself shows neither, up to three of the links that look like its job listings are looked at the same way, two levels deep and at most six pages in all: links on the same site (a jobs subdomain such as `jobs.acme.com` counts), links to hosted job sites, and links whose path contains `careers`, `jobs`, `openings` and similar or whose text says "open positions", "view jobs" and similar.
4. **A page built by scripts** (an empty app shell) is read again with the browser engine when it is on (`ICECRAWL_BROWSER=true`).
5. **Nothing found:** the answer has `total: 0` and a `warning` that says which links were followed.

## Searching several companies

`POST /v2/jobs/search` reads up to 25 boards at once and returns one list.

```bash
curl -s localhost:3002/v2/jobs/search -H "authorization: Bearer $ICECRAWL_API_KEY" -H "content-type: application/json"   -d '{"boards":["greenhouse:anthropic","lever:palantir","https://jobs.ashbyhq.com/ramp"],"query":"backend engineer","remote":true,"limit":30}'
```

- `boards`: careers or job-board URLs, or names: `greenhouse:acme`, `lever:acme`, `ashby:acme` (dots allowed: `ashby:abnormal.ai`), `smartrecruiters:Acme`, `recruitee:acme`, `workday:tenant/wd5/Site`, `keka:acme`, `darwinbox:tenant/companyId`, `zohorecruit:acme` (or `zohorecruit:acme.zohorecruit.in`). Two entries for the same board are read once, and a job listed on two boards is returned once.
- Filters: `query` (every word must appear in the title, company or description), `location` (text the location contains), `remote` (true for remote jobs only), `limit` (default 50).
- The answer has `boardsRead`, `scanned` (jobs looked at), `total`, `jobs`, `errors` (boards that could not be read, with the reason) and `boards` (jobs read and matched on each board, with a `note` when one added nothing). The `warning` names the boards where no job list was found. A `location` naming a country, or an Indian city, is also sent to SmartRecruiters as its `country` filter. Each board is read up to 1000 jobs, four boards at a time.
- Read on with `offset` set to `nextOffset` and the same boards and filters. The list of the first call (offset 0) is kept for 30 minutes, so later pages stay stable; when it is gone, for example after a restart, the boards are read again and a `warning` says so.
- A company name ("Acme") also works in place of a board: it is looked up on Greenhouse, Lever, Ashby, SmartRecruiters and Recruitee, and the answer says which board was read, because two companies can have the same name. Workday boards need the full address.
- `maxYears` uses the years a job title asks for (any "N years" in the title), else the description's first statement of the experience asked (or a lower "or N years" alternative beside it). Jobs that state none (including all SmartRecruiters and Workday lists, which have no description) are kept, and the warning counts them.
- Workday tenants behind a Cloudflare bot check cannot be read; IceCrawl reports this and does not try to get past it.
- It only searches the boards you list. It is not a search of the whole web. SDK: `searchJobs()`; MCP: `icecrawl_search_jobs`.

## Limits

- It reads one company at a time. It does not search across companies or job-board sites.
- It does not get past sites that block the request (Indeed, Glassdoor, Naukri and similar block cloud addresses); those return a blocked verdict as any scrape does, with a hint on what to try. From a home connection with the browser engine on, Indeed India, Glassdoor, Instahyre, Internshala and Cutshort loaded in testing; Naukri still refused. Running IceCrawl on your own computer, or through your own proxies (`docs/stealth.md`), is the way to reach them; a hosted server on a cloud address usually cannot.
- Job text comes from outside and is untrusted: the MCP tool marks it so, and the usual injection scan runs on scraped pages.
- Workday returns at most the `limit` newest postings, 20 per request. The ATS API calls go straight to the vendors' public hosts, which are fixed in the code and never taken from the request.
