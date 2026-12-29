import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import { IceCrawlError, normalizeScrapeRequest, type SignedReceipt } from '@icecrawl/core';
import type { Engine, SearchProvider, SessionManager } from '@icecrawl/engines';
import type { ScraperConfig } from '@icecrawl/scraper';
import { sha256Hex, type PrivateSigningKey } from '@icecrawl/trust';
import type { MapDeps } from './jobs/map';
import { registerJobRoutes, type JobsDeps } from './routes/jobs';
import { registerMapRoute } from './routes/map';
import { registerJobBoardRoute } from './routes/job-board';
import type { JsonFetcher, TextFetcher } from './jobs/careers';
import { registerAdminRoutes } from './routes/admin';
import { registerActorRoutes } from './routes/actors';
import { registerAgentRoutes } from './routes/agent';
import { registerDashboardRoutes } from './routes/dashboard';
import { registerIndexRoutes } from './routes/index-search';
import { registerInteractRoutes } from './routes/interact';
import type { DataProvider } from './index-search/providers';
import { registerMonitorRoutes } from './routes/monitor';
import { registerParseRoutes } from './routes/parse';
import type { MonitorStore } from './monitor/types';
import { registerExtractRoutes } from './routes/extract';
import { registerSearchRoute } from './routes/search';
import { registerTeamRoutes } from './routes/team';
import type { RateLimiter } from './ratelimit';
import { scrapeAndPersist, type ExtractionDeps } from './scrape-service';
import { snapshotKey, type SnapshotStore, type Store } from './store/types';

export interface AppDeps {
  store: Store;
  snapshots: SnapshotStore;
  engines: readonly Engine[];
  scraper: ScraperConfig;
  useAuth: boolean;
  signer?: PrivateSigningKey;
  jobs?: JobsDeps;
  map?: Pick<MapDeps, 'fetcher'>;
  /** Reads the job-board APIs behind POST /v2/jobs; tests replace it. */
  jsonFetcher?: JsonFetcher;
  /** Reads the job feeds that are not JSON (Zoho Recruit's RSS); tests replace it. */
  textFetcher?: TextFetcher;
  extraction?: ExtractionDeps;
  search?: SearchProvider | null;
  searchMaxScrape?: number;
  /** Largest file accepted by POST /v2/parse, in bytes (default 50 MiB). */
  maxUploadBytes?: number;
  /** Browser sessions behind /v2/interact; omit when the browser engine is off. */
  sessions?: SessionManager | null;
  monitors?: MonitorStore | null;
  /** External sources for POST /v2/index/search, besides the pages stored by scrapes. */
  providers?: readonly DataProvider[];
  /** Serve the web dashboard at /dashboard (default true). */
  dashboard?: boolean;
  /** Enables key management (/admin/keys) for the dashboard; leave unset to keep it off. */
  adminToken?: string;
  /** Key management without a token; only for a server that nobody else can reach. */
  adminOpen?: boolean;
  /** Shortest time between two scheduled monitor runs (default 15). */
  monitorMinIntervalMinutes?: number;
  /** Limits work-creating (POST) requests per API key; omit for no limit. */
  rateLimiter?: RateLimiter | null;
  team?: { workerConcurrency?: number };
  /** Health of the dependencies behind /ready: each value is 'ok' or a short reason. */
  ready?: () => Promise<Record<string, string>>;
  logger?: FastifyServerOptions['logger'];
}

declare module 'fastify' {
  interface FastifyRequest {
    apiKeyId: string | null;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PLANNED: Record<string, number> = {
};

function errorHandler(err: unknown, _req: FastifyRequest, reply: FastifyReply) {
  if (err instanceof IceCrawlError) {
    return reply.status(err.status).send({ success: false, code: err.code, error: err.message });
  }
  const fe = err as { statusCode?: number; message?: string };
  if (fe.statusCode && fe.statusCode >= 400 && fe.statusCode < 500) {
    return reply.status(fe.statusCode).send({ success: false, code: 'VALIDATION', error: fe.message ?? 'Bad request' });
  }
  console.error(err);
  return reply.status(500).send({ success: false, code: 'INTERNAL', error: 'Internal server error' });
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 1_000_000 });
  app.decorateRequest('apiKeyId', null);
  app.setErrorHandler(errorHandler);

  app.setNotFoundHandler((req, reply) => {
    const segment = req.url.split('?')[0].split('/')[2];
    if (req.url.startsWith('/v2/') && segment && PLANNED[segment] !== undefined) {
      return reply.status(501).send({
        success: false,
        code: 'NOT_IMPLEMENTED',
        error: `/v2/${segment} is planned for phase ${PLANNED[segment]} of the IceCrawl roadmap.`,
      });
    }
    return reply.status(404).send({ success: false, code: 'NOT_FOUND', error: 'Route not found' });
  });

  // probes run every few seconds: keep them out of the request log
  app.get('/health', { logLevel: 'silent' }, async () => ({ ok: true }));

  app.get('/ready', { logLevel: 'silent' }, async (_req, reply) => {
    const checks = deps.ready ? await deps.ready() : {};
    const ok = Object.values(checks).every((v) => v === 'ok');
    return reply.status(ok ? 200 : 503).send({ ok, checks });
  });

  if (deps.dashboard !== false) registerDashboardRoutes(app);
  registerAdminRoutes(app, { store: deps.store, adminToken: deps.adminToken, adminOpen: deps.adminOpen });

  app.get('/.well-known/icecrawl-keys.json', async () => ({ keys: await deps.store.listPublicKeys() }));

  app.register(
    async (v2) => {
      v2.addHook('preHandler', async (req, reply) => {
        if (deps.useAuth) {
          const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
          if (!match) throw new IceCrawlError('UNAUTHORIZED', 'Missing bearer token');
          const row = await deps.store.findApiKeyByHash(sha256Hex(match[1]));
          if (!row || row.revoked) throw new IceCrawlError('UNAUTHORIZED', 'Invalid API key');
          req.apiKeyId = row.id;
        }
        // Polling and reading are free; only requests that start work count against the limit.
        if (deps.rateLimiter && req.method === 'POST') {
          const r = await deps.rateLimiter.hit(req.apiKeyId ?? req.ip);
          reply.header('x-ratelimit-limit', r.limit).header('x-ratelimit-remaining', r.remaining).header('x-ratelimit-reset', Math.ceil(r.resetMs / 1000));
          if (!r.allowed) {
            reply.header('retry-after', Math.max(1, Math.ceil(r.resetMs / 1000)));
            throw new IceCrawlError('RATE_LIMITED', `Rate limit of ${r.limit} requests per minute exceeded. Retry in ${Math.max(1, Math.ceil(r.resetMs / 1000))} s.`);
          }
        }
      });

      v2.post('/scrape', async (req, reply) => {
        const normalized = normalizeScrapeRequest(req.body);
        const { status, payload } = await scrapeAndPersist(deps, normalized, { apiKeyId: req.apiKeyId });
        return reply.status(status).send(payload);
      });

      registerJobRoutes(v2, deps);
      registerMapRoute(v2, deps);
      registerJobBoardRoute(v2, deps);
      registerSearchRoute(v2, deps);
      registerExtractRoutes(v2, deps);
      registerParseRoutes(v2, deps);
      registerInteractRoutes(v2, deps);
      registerAgentRoutes(v2, deps);
      registerActorRoutes(v2, deps);
      registerIndexRoutes(v2, { store: deps.store, providers: deps.providers, injection: deps.scraper.injection });
      registerMonitorRoutes(v2, { monitors: deps.monitors, queues: deps.jobs?.queues, useAuth: deps.useAuth, allowPrivateNetworks: deps.jobs?.allowPrivateNetworks, monitorMinIntervalMinutes: deps.monitorMinIntervalMinutes });
      registerTeamRoutes(v2, { store: deps.store, useAuth: deps.useAuth, workerConcurrency: deps.team?.workerConcurrency });

      v2.get<{ Params: { id: string } }>('/scrape/:id', async (req) => {
        const rec = UUID.test(req.params.id) ? await deps.store.getScrape(req.params.id) : null;
        if (!rec || (deps.useAuth && rec.apiKeyId !== req.apiKeyId)) throw new IceCrawlError('NOT_FOUND', 'Scrape not found');
        return rec.response;
      });

      const loadReceipt = async (req: FastifyRequest, id: string): Promise<SignedReceipt> => {
        const rec = UUID.test(id) ? await deps.store.getScrape(id) : null;
        const signed = rec ? await deps.store.getSignedReceipt(rec.id) : null;
        if (!rec || !signed || (deps.useAuth && rec.apiKeyId !== req.apiKeyId)) {
          throw new IceCrawlError('NOT_FOUND', 'Receipt not found');
        }
        return signed;
      };

      v2.get<{ Params: { id: string } }>('/receipts/:id', async (req) => {
        const { receipt, signature } = await loadReceipt(req, req.params.id);
        return { success: true, data: receipt, signature };
      });

      v2.get<{ Params: { id: string } }>('/receipts/:id/snapshot', async (req, reply) => {
        const { receipt } = await loadReceipt(req, req.params.id);
        const bytes = receipt.htmlSha256 ? await deps.snapshots.get(snapshotKey(receipt.htmlSha256)) : null;
        if (!bytes) throw new IceCrawlError('NOT_FOUND', 'Snapshot not found');
        // the stored page is untrusted: whatever opens this URL must treat it as an inert download
        return reply
          .header('content-type', receipt.contentType || 'application/octet-stream')
          .header('content-security-policy', 'sandbox')
          .header('x-content-type-options', 'nosniff')
          .send(Buffer.from(bytes));
      });

      v2.get<{ Params: { id: string } }>('/receipts/:id/screenshot', async (req, reply) => {
        const { receipt } = await loadReceipt(req, req.params.id);
        const bytes = receipt.screenshotSha256 ? await deps.snapshots.get(snapshotKey(receipt.screenshotSha256)) : null;
        if (!bytes) throw new IceCrawlError('NOT_FOUND', 'Screenshot not found');
        return reply.header('content-type', 'image/png').send(Buffer.from(bytes));
      });
    },
    { prefix: '/v2' },
  );

  return app;
}
