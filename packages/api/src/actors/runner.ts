import { IceCrawlError } from '@icecrawl/core';
import type { JobDeps } from '../jobs/processor';
import type { JobRecord } from '../store/types';
import { findActor } from './index';

export interface StoredActorRun {
  actor: string;
  input: Record<string, unknown>;
}

export async function processActorJob(deps: JobDeps, job: JobRecord): Promise<void> {
  try {
    const req = job.request as unknown as StoredActorRun;
    const actor = findActor(req.actor);
    if (!actor) throw new IceCrawlError('NOT_FOUND', `This worker has no actor "${req.actor}".`);
    const { stats, warnings } = await actor.run(
      {
        deps,
        job,
        push: (key, item) => deps.store.addActorItem(job.id, key, item),
        active: async () => {
          const now = await deps.store.getJob(job.id);
          return now?.status === 'scraping' && now.total < now.limit;
        },
      },
      actor.input.parse(req.input),
    );
    await deps.store.saveJobResult(job.id, { stats, ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}) }, null);
    await deps.store.finalizeJob(job.id, 'completed');
  } catch (err) {
    if (!(err instanceof IceCrawlError)) console.error('[icecrawl] actor run failed:', err);
    const e = err instanceof IceCrawlError ? err : new IceCrawlError('INTERNAL', 'The actor failed unexpectedly.');
    await deps.store.saveJobResult(job.id, { error: e.message, code: e.code }, null);
    await deps.store.finalizeJob(job.id, 'failed');
  }
}
