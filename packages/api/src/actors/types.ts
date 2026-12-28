import type { z } from 'zod/v4';
import type { JobDeps } from '../jobs/processor';
import type { JobRecord } from '../store/types';

export interface ActorContext {
  deps: JobDeps;
  job: JobRecord;
  /** Stores one result right away. The key identifies it within the run; a repeated key is ignored. False when it was not stored. */
  push(key: string, item: Record<string, unknown>): Promise<boolean>;
  /** False once the run was aborted, timed out or reached its result limit: stop working. */
  active(): Promise<boolean>;
}

/** What a finished run says about itself; shown as `stats` and `warning` in its status. */
export interface ActorSummary {
  stats: Record<string, number>;
  warnings: string[];
}

export interface Actor<S extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  input: S;
  /** How many results the run may store. */
  maxItems(input: z.output<S>): number;
  run(ctx: ActorContext, input: z.output<S>): Promise<ActorSummary>;
}
