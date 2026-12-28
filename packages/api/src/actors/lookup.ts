import { createHash } from 'node:crypto';
import { IceCrawlError } from '@icecrawl/core';

export interface LookupResult {
  data: Record<string, unknown>;
  /** What the call cost, when the service said so. */
  credits?: number;
}

/** Runs one paid data lookup. The same `runId` with the same input is charged once, also when the job is delivered again. */
export type DataLookup = (runId: string, provider: string, capability: string, options: Record<string, unknown>) => Promise<LookupResult>;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' ? (v as Obj) : {});
const messageOf = (v: unknown): string => (typeof v === 'string' ? v : String(obj(v).message ?? obj(v).code ?? 'unknown error')).slice(0, 300);

/** Licensed data providers behind Firecrawl's API (https://docs.firecrawl.dev/features/alexandria), paid with the operator's own key. */
export function makeFirecrawlLookup(apiKey: string, doFetch: typeof fetch = fetch): DataLookup {
  return async (runId, provider, capability, options) => {
    const body = JSON.stringify({ alexandria: { provider, capability, options } });
    let res: Response;
    let reply: Obj;
    try {
      res = await doFetch('https://api.firecrawl.dev/v2/scrape', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'x-request-id': `${runId}:${createHash('sha256').update(body).digest('hex').slice(0, 32)}` },
        body,
        signal: AbortSignal.timeout(90_000),
      });
      reply = obj(await res.json().catch(() => ({})));
    } catch {
      throw new IceCrawlError('TARGET_ERROR', 'Firecrawl could not be reached');
    }
    if (res.status === 401) throw new IceCrawlError('TARGET_ERROR', 'Firecrawl does not accept ICECRAWL_FIRECRAWL_API_KEY');
    if (res.status === 402) throw new IceCrawlError('TARGET_ERROR', 'the Firecrawl account has no credits left');
    if (res.status === 429) throw new IceCrawlError('RATE_LIMITED', 'Firecrawl asks to slow down; try again later');
    const link = obj(reply.requiresAction).url;
    if (!res.ok || reply.success === false) throw new IceCrawlError('TARGET_ERROR', `Firecrawl answered ${res.status}: ${messageOf(reply.error)}${typeof link === 'string' ? ` (${link})` : ''}`);
    const data = obj(reply.data);
    const item = obj((Array.isArray(data.alexandria) ? data.alexandria : [])[0]);
    if (item.error) throw new IceCrawlError('TARGET_ERROR', `${provider} failed: ${messageOf(item.error)}`);
    if (!item.data) throw new IceCrawlError('EXTRACTION_FAILED', `${provider} answered without data`);
    const credits = item.creditsCost ?? data.creditsCost;
    return { data: obj(item.data), ...(typeof credits === 'number' ? { credits } : {}) };
  };
}
