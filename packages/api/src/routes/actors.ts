import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod/v4';
import { IceCrawlError } from '@icecrawl/core';
import { ACTORS, findActor } from '../actors/index';
import { toCsv } from '../actors/csv';
import type { JobRecord, JobStatus, Store } from '../store/types';
import type { JobsDeps } from './jobs';

export interface ActorRouteDeps {
  store: Store;
  useAuth: boolean;
  jobs?: JobsDeps;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Collected data is worth keeping longer than a scrape job. */
const RETENTION_HOURS = 30 * 24;
/** Keeps a whole dataset small enough for one CSV download. */
const MAX_ITEMS_PER_RUN = 50_000;
const STATUS: Record<JobStatus, string> = { scraping: 'RUNNING', completed: 'SUCCEEDED', failed: 'FAILED', cancelled: 'ABORTED' };

const itemsQuery = z.object({
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  format: z.enum(['json', 'csv']).default('json'),
});

const issues = (e: z.ZodError, root: string) => e.issues.map((i) => `${i.path.join('.') || root}: ${i.message}`).join('; ');

function runBody(job: JobRecord) {
  const result = job.result ?? {};
  return {
    id: job.id,
    actor: job.request.actor,
    status: STATUS[job.status],
    input: job.request.input,
    itemCount: job.total,
    startedAt: job.createdAt,
    ...(job.completedAt ? { finishedAt: job.completedAt } : {}),
    expiresAt: job.expiresAt,
    ...result,
  };
}

/** Actors, runs and datasets: the model is Apify's (docs/actors.md), the code runs here. */
export function registerActorRoutes(v2: FastifyInstance, deps: ActorRouteDeps): void {
  async function find(id: string, apiKeyId: string | null): Promise<JobRecord> {
    const job = UUID.test(id) ? await deps.store.getJob(id) : null;
    if (!job || job.type !== 'actor' || (deps.useAuth && job.apiKeyId !== apiKeyId) || Date.parse(job.expiresAt) < Date.now()) {
      throw new IceCrawlError('NOT_FOUND', 'Actor run not found');
    }
    return job;
  }

  v2.get('/actors', async () => ({
    success: true,
    actors: ACTORS.map((a) => ({ name: a.name, title: a.title, description: a.description, inputSchema: z.toJSONSchema(a.input, { io: 'input' }) })),
  }));

  v2.post<{ Params: { name: string } }>('/actors/:name/runs', async (req) => {
    if (!deps.jobs) throw new IceCrawlError('NOT_IMPLEMENTED', 'The job queue is not configured on this server.');
    const actor = findActor(req.params.name);
    if (!actor) throw new IceCrawlError('NOT_FOUND', `There is no actor "${req.params.name}". Available: ${ACTORS.map((a) => a.name).join(', ')}.`);
    const parsed = actor.input.safeParse(req.body ?? {});
    if (!parsed.success) throw new IceCrawlError('VALIDATION', issues(parsed.error, 'input'));
    const id = randomUUID();
    await deps.store.createJob({
      id,
      type: 'actor',
      apiKeyId: req.apiKeyId,
      request: { actor: actor.name, input: parsed.data },
      webhook: null,
      limit: Math.min(actor.maxItems(parsed.data), MAX_ITEMS_PER_RUN),
      expiresAt: new Date(Date.now() + Math.max(RETENTION_HOURS, deps.jobs.ttlHours) * 3_600_000),
    });
    await deps.jobs.queues.addActor(id);
    return { success: true, id };
  });

  v2.get('/actor-runs', async (req) => ({ success: true, runs: (await deps.store.listJobs(req.apiKeyId, 'actor', 100)).map(runBody) }));

  v2.get<{ Params: { id: string } }>('/actor-runs/:id', async (req) => ({ success: true, ...runBody(await find(req.params.id, req.apiKeyId)) }));

  v2.post<{ Params: { id: string } }>('/actor-runs/:id/abort', async (req) => {
    const job = await find(req.params.id, req.apiKeyId);
    await deps.store.cancelJob(job.id);
    return { success: true, ...runBody(await find(job.id, req.apiKeyId)) };
  });

  // readable while the run is going and after it failed or was aborted: results are stored as they are found
  v2.get<{ Params: { id: string } }>('/actor-runs/:id/items', async (req, reply) => {
    const job = await find(req.params.id, req.apiKeyId);
    const q = itemsQuery.safeParse(req.query);
    if (!q.success) throw new IceCrawlError('VALIDATION', issues(q.error, 'query'));
    const { offset, limit, format } = q.data;
    // a file has no "next page": without a limit it holds every result
    const items = await deps.store.listActorItems(job.id, offset, limit ?? (format === 'csv' ? MAX_ITEMS_PER_RUN : 1000));
    if (format === 'json') return { success: true, total: job.total, offset, items };
    return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${job.request.actor}-${job.id}.csv"`).send(toCsv(items));
  });
}
