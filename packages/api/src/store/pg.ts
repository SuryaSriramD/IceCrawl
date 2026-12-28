import postgres from 'postgres';
import type { PublicKeyEntry, Receipt, ReceiptSignature, SignedReceipt, Verdict } from '@icecrawl/core';
import type { ActivityRow, ApiKeyListing, ApiKeyRow, IndexHit, JobError, JobRecord, JobStatus, JobType, NewJob, ScrapeRecord, SnapshotMeta, Store, Usage } from './types';

export function createSql(url: string): postgres.Sql {
  return postgres(url, { onnotice: () => {}, max: 10 });
}

const jobFromRow = (r: postgres.Row): JobRecord => ({
  id: r.id,
  type: r.type,
  apiKeyId: r.api_key_id,
  status: r.status,
  request: r.request,
  webhook: r.webhook,
  limit: r.page_limit,
  total: r.total,
  completed: r.completed,
  failed: r.failed,
  createdAt: new Date(r.created_at).toISOString(),
  completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
  expiresAt: new Date(r.expires_at).toISOString(),
  result: r.result ?? null,
  tokensUsed: r.tokens_used ?? null,
});

export class PgStore implements Store {
  constructor(private readonly sql: postgres.Sql) {}

  async findApiKeyByHash(hash: string): Promise<ApiKeyRow | null> {
    const [r] = await this.sql`select id, name, revoked_at from api_keys where hash = ${hash}`;
    return r ? { id: r.id, name: r.name, revoked: r.revoked_at !== null } : null;
  }

  async createApiKey(k: { id: string; hash: string; name: string }): Promise<void> {
    await this.sql`insert into api_keys (id, hash, name) values (${k.id}, ${k.hash}, ${k.name})`;
  }

  async listApiKeys(): Promise<ApiKeyListing[]> {
    const rows = await this.sql`select id, name, created_at, revoked_at from api_keys order by created_at desc, id`;
    return rows.map((r) => ({ id: r.id, name: r.name, revoked: r.revoked_at !== null, createdAt: new Date(r.created_at).toISOString() }));
  }

  async revokeApiKey(id: string): Promise<void> {
    await this.sql`update api_keys set revoked_at = now() where id = ${id}`;
  }

  async saveScrape(
    rec: ScrapeRecord,
    receipt: Receipt,
    snapshot: SnapshotMeta | null,
    signature: ReceiptSignature | null = null,
  ): Promise<void> {
    await this.sql.begin(async (tx) => {
      await tx`
        insert into scrapes (id, api_key_id, job_id, url, final_url, verdict, confidence, engine, status_code, markdown, metadata, response, created_at)
        values (${rec.id}, ${rec.apiKeyId}, ${rec.jobId ?? null}, ${rec.url}, ${rec.finalUrl}, ${rec.verdict}, ${rec.confidence}, ${rec.engine},
                ${rec.statusCode}, ${rec.markdown}, ${tx.json(rec.metadata as never)}, ${tx.json(rec.response as never)}, ${rec.createdAt})`;
      if (snapshot) {
        await tx`insert into snapshots (scrape_id, html_sha256, storage_key, bytes)
                 values (${rec.id}, ${snapshot.sha256}, ${snapshot.key}, ${snapshot.bytes})`;
      }
      await tx`insert into receipts (id, body, signature, key_id)
               values (${rec.id}, ${tx.json(receipt as never)}, ${signature?.sig ?? null}, ${signature?.keyId ?? null})`;
    });
  }

  async getScrape(id: string): Promise<ScrapeRecord | null> {
    const [r] = await this.sql`select * from scrapes where id = ${id}`;
    if (!r) return null;
    return {
      id: r.id,
      apiKeyId: r.api_key_id,
      url: r.url,
      finalUrl: r.final_url,
      verdict: r.verdict as Verdict,
      confidence: r.confidence,
      engine: r.engine,
      statusCode: r.status_code,
      markdown: r.markdown,
      metadata: r.metadata,
      response: r.response,
      createdAt: new Date(r.created_at).toISOString(),
    };
  }

  async getReceipt(id: string): Promise<Receipt | null> {
    return (await this.getSignedReceipt(id))?.receipt ?? null;
  }

  async getSignedReceipt(id: string): Promise<SignedReceipt | null> {
    const [r] = await this.sql`select body, signature, key_id from receipts where id = ${id}`;
    if (!r) return null;
    return {
      receipt: r.body as Receipt,
      signature: r.signature && r.key_id ? { alg: 'Ed25519', keyId: r.key_id, sig: r.signature } : null,
    };
  }

  async registerPublicKey(e: PublicKeyEntry): Promise<void> {
    await this.sql`
      insert into signing_keys (key_id, public_key, created_at, retired_at)
      values (${e.keyId}, ${e.publicKey}, ${e.createdAt}, ${e.retiredAt})
      on conflict (key_id) do nothing`;
  }

  async listPublicKeys(): Promise<PublicKeyEntry[]> {
    const rows = await this.sql`select key_id, public_key, created_at, retired_at from signing_keys order by created_at, key_id`;
    return rows.map((r) => ({
      keyId: r.key_id,
      alg: 'Ed25519' as const,
      publicKey: r.public_key,
      createdAt: new Date(r.created_at).toISOString(),
      retiredAt: r.retired_at ? new Date(r.retired_at).toISOString() : null,
    }));
  }

  async retireKey(keyId: string): Promise<void> {
    await this.sql`update signing_keys set retired_at = now() where key_id = ${keyId} and retired_at is null`;
  }

  async createJob(j: NewJob): Promise<void> {
    await this.sql`
      insert into jobs (id, type, api_key_id, request, webhook, page_limit, expires_at)
      values (${j.id}, ${j.type}, ${j.apiKeyId}, ${this.sql.json(j.request as never)}, ${j.webhook ? this.sql.json(j.webhook as never) : null}, ${j.limit}, ${j.expiresAt.toISOString()})`;
  }

  async getJob(id: string): Promise<JobRecord | null> {
    const [r] = await this.sql`select * from jobs where id = ${id}`;
    return r ? jobFromRow(r) : null;
  }

  async saveJobResult(jobId: string, result: Record<string, unknown>, tokensUsed: number | null): Promise<void> {
    await this.sql`update jobs set result = ${this.sql.json(result as never)}, tokens_used = ${tokensUsed} where id = ${jobId}`;
  }

  async reserveUrls(jobId: string, requested: number): Promise<number> {
    const [r] = await this.sql`
      with old as (select id, total, page_limit from jobs where id = ${jobId} and status = 'scraping' for update)
      update jobs set total = jobs.total + least(${requested}::int, greatest(old.page_limit - old.total, 0))
      from old where jobs.id = old.id
      returning least(${requested}::int, greatest(old.page_limit - old.total, 0)) as granted`;
    return r ? Number(r.granted) : 0;
  }

  async recordPageResult(jobId: string, url: string, outcome: 'completed' | 'failed') {
    const [r] = await this.sql`
      with added as (
        insert into job_page_results (job_id, url_md5) select id, md5(${url}::text) from jobs where id = ${jobId}
        on conflict do nothing returning job_id)
      update jobs set
        completed = completed + (case when ${outcome} = 'completed' then (select count(*)::int from added) else 0 end),
        failed = failed + (case when ${outcome} = 'failed' then (select count(*)::int from added) else 0 end)
      where id = ${jobId}
      returning total, completed, failed, status`;
    if (!r) throw new Error(`unknown job ${jobId}`);
    return { total: r.total, completed: r.completed, failed: r.failed, status: r.status as JobStatus };
  }

  async finalizeJob(jobId: string, status: 'completed' | 'failed'): Promise<JobRecord | null> {
    const [r] = await this.sql`
      update jobs set status = ${status}, completed_at = now() where id = ${jobId} and status = 'scraping' returning *`;
    return r ? jobFromRow(r) : null;
  }

  async cancelJob(jobId: string): Promise<boolean> {
    const rows = await this.sql`
      update jobs set status = 'cancelled', completed_at = now() where id = ${jobId} and status = 'scraping' returning id`;
    return rows.length > 0;
  }

  async addJobError(jobId: string, e: { url: string; error: string; code: string | null; kind: 'error' | 'robots' }): Promise<void> {
    await this.sql`insert into job_errors (job_id, url, error, code, kind) values (${jobId}, ${e.url}, ${e.error}, ${e.code}, ${e.kind})`;
  }

  async listJobErrors(jobId: string): Promise<JobError[]> {
    const rows = await this.sql`select id, url, error, code, kind, created_at from job_errors where job_id = ${jobId} order by created_at, id`;
    return rows.map((r) => ({
      id: r.id,
      url: r.url,
      error: r.error,
      code: r.code,
      kind: r.kind,
      timestamp: new Date(r.created_at).toISOString(),
    }));
  }

  async listJobPages(jobId: string, skip: number, maxBytes: number) {
    const batch = 500;
    const rows = await this.sql`
      select response->'data' as data, length(response::text) as size
      from scrapes where job_id = ${jobId} and (response->>'success') = 'true'
      order by seq offset ${skip} limit ${batch + 1}`;
    const items: Record<string, unknown>[] = [];
    let bytes = 0;
    let more = rows.length > batch;
    for (const row of rows.slice(0, batch)) {
      const size = Number(row.size);
      if (items.length > 0 && bytes + size > maxBytes) {
        more = true;
        break;
      }
      items.push(row.data as Record<string, unknown>);
      bytes += size;
    }
    return { items, nextSkip: more ? skip + items.length : null };
  }

  async addActorItem(jobId: string, key: string, item: Record<string, unknown>): Promise<boolean> {
    const rows = await this.sql`
      with job as (select id, total, page_limit from jobs where id = ${jobId} and status = 'scraping' for update),
      added as (
        insert into actor_items (job_id, key, item)
        select id, ${key}, ${JSON.stringify(item)}::text::json from job where total < page_limit
        on conflict do nothing returning job_id)
      update jobs set total = jobs.total + 1, completed = jobs.completed + 1
      from added where jobs.id = added.job_id returning jobs.id`;
    return rows.length > 0;
  }

  async listActorItems(jobId: string, offset: number, limit: number): Promise<Record<string, unknown>[]> {
    const rows = await this.sql`select item from actor_items where job_id = ${jobId} order by seq offset ${offset} limit ${limit}`;
    return rows.map((r) => r.item as Record<string, unknown>);
  }

  async listJobPageUrls(jobId: string): Promise<string[]> {
    const rows = await this.sql`select url from scrapes where job_id = ${jobId} and (response->>'success') = 'true'`;
    return rows.map((r) => r.url as string);
  }

  async listRunningJobs(): Promise<JobRecord[]> {
    return (await this.sql`select * from jobs where status = 'scraping' order by created_at`).map(jobFromRow);
  }

  async listActiveJobs(apiKeyId: string | null): Promise<JobRecord[]> {
    const rows = await this.sql`
      select * from jobs where status = 'scraping' and api_key_id is not distinct from ${apiKeyId} order by created_at`;
    return rows.map(jobFromRow);
  }

  async listJobs(apiKeyId: string | null, type: JobType, limit: number): Promise<JobRecord[]> {
    const rows = await this.sql`
      select * from jobs where type = ${type} and api_key_id is not distinct from ${apiKeyId} order by created_at desc limit ${limit}`;
    return rows.map(jobFromRow);
  }

  async deleteExpiredJobs(now: Date): Promise<number> {
    const rows = await this.sql`delete from jobs where expires_at < ${now.toISOString()} returning id`;
    return rows.length;
  }

  async failStaleJobs(olderThan: Date): Promise<number> {
    const stopped = this.sql.json({ error: 'The job did not finish in time and was stopped.', code: 'TIMEOUT' } as never);
    const rows = await this.sql`
      update jobs set status = 'failed', completed_at = now(), result = coalesce(result, ${stopped})
      where status = 'scraping' and created_at < ${olderThan.toISOString()} returning id`;
    return rows.length;
  }

  async usageBetween(apiKeyId: string | null, from: Date, to: Date): Promise<Usage> {
    const [s] = await this.sql`
      select count(*)::int as n from scrapes
      where api_key_id is not distinct from ${apiKeyId} and created_at >= ${from.toISOString()} and created_at < ${to.toISOString()}`;
    const [j] = await this.sql`
      select coalesce(sum(tokens_used), 0)::int as n from jobs
      where api_key_id is not distinct from ${apiKeyId} and created_at >= ${from.toISOString()} and created_at < ${to.toISOString()}`;
    return { scrapes: s.n, tokens: j.n };
  }

  async recentScrapes(apiKeyId: string | null, o: { limit: number; before?: string; endpoint?: string }): Promise<ActivityRow[]> {
    const before = o.before ?? null;
    const endpoint = o.endpoint ?? null;
    const rows = await this.sql`
      select s.id, s.url, s.created_at,
             case j.type when 'batch' then 'batch_scrape' else coalesce(j.type, 'scrape') end as endpoint
      from scrapes s left join jobs j on j.id = s.job_id
      where s.api_key_id is not distinct from ${apiKeyId}
        and (${before}::timestamptz is null or s.created_at < ${before}::timestamptz)
        and (${endpoint}::text is null or (case j.type when 'batch' then 'batch_scrape' else coalesce(j.type, 'scrape') end) = ${endpoint}::text)
      order by s.created_at desc, s.id desc
      limit ${o.limit}`;
    return rows.map((r) => ({ id: r.id, endpoint: r.endpoint, createdAt: new Date(r.created_at).toISOString(), url: r.url }));
  }

  async latestScrapeAt(apiKeyId: string | null): Promise<string | null> {
    const [r] = await this.sql`
      select max(created_at) as t from scrapes where api_key_id is not distinct from ${apiKeyId} and (response->>'success') = 'true'`;
    return r?.t ? new Date(r.t).toISOString() : null;
  }

  async searchScrapes(apiKeyId: string | null, query: string, limit: number, urlPrefix?: string): Promise<IndexHit[]> {
    const prefix = urlPrefix ? `${urlPrefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    const rows = await this.sql`
      select s.id, s.final_url, s.created_at, s.metadata->>'title' as title,
             ts_rank(to_tsvector('simple', left(coalesce(s.markdown, ''), 200000)), q.q) as rank,
             ts_headline('simple', left(s.markdown, 200000), q.q, 'MaxWords=40, MinWords=15, StartSel="", StopSel=""') as snippet
      from scrapes s, websearch_to_tsquery('simple', ${query}) as q(q)
      where s.api_key_id is not distinct from ${apiKeyId}
        and (s.response->>'success') = 'true'
        and to_tsvector('simple', left(coalesce(s.markdown, ''), 200000)) @@ q.q
        and (${prefix}::text is null or s.final_url like ${prefix}::text)
        -- only the newest successful copy of a URL is searchable, so a page that no longer says it is not found by it
        and not exists (
          select 1 from scrapes n
          where n.api_key_id is not distinct from s.api_key_id and n.final_url = s.final_url
            and n.created_at > s.created_at and (n.response->>'success') = 'true')
      order by rank desc, s.created_at desc
      limit ${limit}`;
    return rows.map((r) => ({
      scrapeId: r.id,
      url: r.final_url,
      title: r.title,
      snippet: String(r.snippet).replace(/\s+/g, ' ').trim(),
      score: Number(r.rank),
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  async ping(): Promise<void> {
    await this.sql`select 1`;
  }

  async close(): Promise<void> {
    await this.sql.end();
  }
}
