export interface PageJobData {
  kind: 'page';
  jobId: string;
  url: string;
  depth: number;
  external: boolean;
  /** Size of the owning job; smaller jobs run first so a 4-page batch is not stuck behind a 50-page one. */
  priority?: number;
}

export interface DiscoverJobData {
  kind: 'discover';
  jobId: string;
}

export interface ExtractJobData {
  kind: 'extract';
  jobId: string;
}

export interface AgentJobData {
  kind: 'agent';
  jobId: string;
}

export interface ActorJobData {
  kind: 'actor';
  jobId: string;
}

export interface MonitorJobData {
  kind: 'monitor';
  checkId: string;
}

export type ScrapeJobData = PageJobData | DiscoverJobData | ExtractJobData | AgentJobData | ActorJobData | MonitorJobData;

export interface WebhookJobData {
  jobId: string;
  webhookId: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

export type SlotResult = { ok: true; release(): Promise<void> } | { ok: false; retryInMs: number };

export interface JobQueues {
  addPages(items: Array<Omit<PageJobData, 'kind'>>): Promise<void>;
  addDiscover(jobId: string): Promise<void>;
  addExtract(jobId: string): Promise<void>;
  addAgent(jobId: string): Promise<void>;
  addActor(jobId: string): Promise<void>;
  addMonitor(checkId: string): Promise<void>;
  addWebhook(data: WebhookJobData): Promise<void>;
  /** Returns the URLs not seen before for this job, in input order. */
  markSeen(jobId: string, urls: string[]): Promise<string[]>;
  acquireSlot(jobId: string, o: { maxConcurrency?: number; delayMs?: number }): Promise<SlotResult>;
  clearJob(jobId: string): Promise<void>;
  /** Ids of the jobs that still have work queued or running. */
  pendingJobIds(): Promise<Set<string>>;
  close(): Promise<void>;
}

/** A handler throws this to say the job must not be retried. */
export class PermanentError extends Error {}

export interface JobContext {
  attemptsMade: number;
  maxAttempts: number;
}

export interface WorkerHandlers {
  scrape(data: ScrapeJobData, ctx: JobContext): Promise<{ delayMs?: number }>;
  webhook(data: WebhookJobData, ctx: JobContext): Promise<void>;
  /** Called when the queue gave up on an item, for example after its worker died twice. */
  lost?(data: ScrapeJobData, reason: string): Promise<void>;
}
