import { randomUUID } from 'node:crypto';
import {
  IceCrawlError,
  type EngineAttempt,
  type ErrorCode,
  type InjectionReport,
  type NormalizedScrape,
  type Receipt,
  type Verdict,
} from '@icecrawl/core';
import { pickEngines, type ActionOutputs, type Engine, type EngineResult, type ProxyPool, type ProxyTier } from '@icecrawl/engines';
import { buildReceipt, classify, scanForInjection, sha256Hex, summarizeScan } from '@icecrawl/trust';
import { CONVERTER } from './convert';
import { buildFeatureFlags } from './flags';
import { jobPostingsFromHtml, type JobPosting } from './job-postings';
import { renderBody } from './render';
import type { HostThrottle } from './throttle';

export interface ScraperConfig {
  allowPrivateNetworks: boolean;
  maxResponseBytes: number;
  strict: boolean;
  injection?: 'off' | 'flag' | 'quarantine';
  /** Operator proxies for proxy: enhanced, stealth and the escalation of proxy: auto. */
  proxies?: ProxyPool | null;
  /** Paces requests to one host that go through a pool proxy. */
  throttle?: HostThrottle | null;
  /** Convert documents in a worker thread so a hostile file cannot stall the server (default true). */
  isolateDocuments?: boolean;
}

export interface ScrapeDeps {
  engines: readonly Engine[];
  config: ScraperConfig;
  now?: () => Date;
}

export interface ScrapeRun {
  id: string;
  requestedUrl: string;
  finalUrl: string;
  statusCode: number;
  contentType: string;
  verdict: Verdict;
  confidence: number;
  reasons: string[];
  engine: string;
  accepted: boolean;
  markdown: string;
  cleanHtml: string;
  rawHtml: string;
  links: string[];
  /** schema.org JobPosting records found in the page; only filled when the jobs format was asked for. */
  jobs: JobPosting[];
  title: string | null;
  description: string | null;
  language: string | null;
  receipt: Receipt;
  snapshot: { bytes: Uint8Array; sha256: string };
  screenshot: Uint8Array | null;
  actions: ActionOutputs | null;
  injection: InjectionReport | null;
  quarantined: boolean;
  warnings: string[];
}

/** Verdicts a better exit address or fingerprint can plausibly fix; anything else is not worth escalating. */
const ESCALATE: ReadonlySet<Verdict> = new Set<Verdict>(['blocked', 'captcha']);

/** Markup of a page that is a JavaScript app shell: its content only appears once a browser runs the scripts. */
const APP_SHELL = /<div[^>]+id=["'](?:root|app|__next|__nuxt)["']|<noscript[^>]*>[^<]*enable javascript/i;

/** True when a page read without a browser is a JavaScript app shell: little text, and the markup of a script-built app. */
export function looksLikeAppShell(rawHtml: string, markdown: string): boolean {
  return markdown.length < 1500 && APP_SHELL.test(rawHtml);
}

/** The proxy tiers to try, in order; null is a direct connection. */
function proxyTiers(mode: string, pool: ProxyPool | null | undefined): Array<ProxyTier | null> {
  if (mode === 'enhanced' || mode === 'stealth') {
    if (!pool?.has(mode)) {
      throw new IceCrawlError('UNSUPPORTED_OPTION', `proxy "${mode}" needs a proxy pool: set ICECRAWL_PROXIES_${mode.toUpperCase()} (see docs/stealth.md).`);
    }
    return [mode];
  }
  if (mode === 'auto') return [null, ...(['enhanced', 'stealth'] as const).filter((t) => pool?.has(t))];
  return [null];
}

const FATAL: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'SSRF_BLOCKED',
  'VALIDATION',
  'UNSUPPORTED_OPTION',
  'RESPONSE_TOO_LARGE',
  'ACTION_FAILED',
]);

/** A page that says the job is gone is an answer: another engine that misses the notice must not turn it into 'ok'. */
const CLOSED_REASONS = new Set(['job_closed_wording', 'job_valid_through_passed', 'greenhouse_closed_job_redirect', 'not_found_redirect', 'redirected_to_listing_page']);
const saysClosed = (a: { reasons: string[] }) => a.reasons.some((r) => CLOSED_REASONS.has(r));

interface Analyzed {
  engine: string;
  result: EngineResult;
  verdict: Verdict;
  confidence: number;
  reasons: string[];
  markdown: string;
  cleanHtml: string;
  rawHtml: string;
  links: string[];
  title: string | null;
  description: string | null;
  language: string | null;
  warnings: string[];
}

async function analyze(engine: string, result: EngineResult, n: NormalizedScrape, isolateDocuments: boolean): Promise<Analyzed> {
  const { kind, text, markdown, cleanHtml, links, title, description, language, warnings, unreadable } = await renderBody(
    result.body,
    result.contentType,
    result.finalUrl,
    {
      onlyMainContent: n.request.onlyMainContent,
      includeTags: n.request.includeTags,
      excludeTags: n.request.excludeTags,
      removeBase64Images: n.request.removeBase64Images,
      isolateDocuments,
    },
  );

  const c = classify({
    statusCode: result.statusCode,
    headers: result.headers,
    html: kind === 'html' ? text : '',
    markdown,
    truncated: result.truncated,
    requestedUrl: n.request.url,
    finalUrl: result.finalUrl,
    unsupportedContentType: kind === 'unsupported' ? `${result.contentType || 'unknown'}${unreadable ? ` (${unreadable})` : ''}` : undefined,
  });

  return { engine, result, ...c, markdown, cleanHtml, rawHtml: text, links, title, description, language, warnings };
}

export async function runScrape(deps: ScrapeDeps, n: NormalizedScrape): Promise<ScrapeRun> {
  const { request } = n;
  const warnings = [...n.warnings];
  const flags = buildFeatureFlags(request);
  const picks = pickEngines(flags, deps.engines);
  if (picks.length === 0) {
    throw new IceCrawlError('NO_ENGINE', `No available engine supports: ${[...flags].join(', ')}`);
  }

  const ignored = [...picks[0].unsupported];
  if (ignored.length > 0) {
    warnings.push(`Engine "${picks[0].engine.name}" does not support: ${ignored.join(', ')}; those options were ignored.`);
  }

  const attempts: EngineAttempt[] = [];
  let last: Analyzed | null = null;
  let lastError: IceCrawlError | null = null;
  const accept = (a: Analyzed) => a.verdict === 'ok' || (a.verdict === 'uncertain' && !deps.config.strict);
  const pool = deps.config.proxies;
  const tiers = proxyTiers(request.proxy, pool);
  const host = new URL(request.url).hostname;
  // one time limit for the whole scrape, however many engines and proxy tiers it takes
  const deadline = Date.now() + request.timeout;

  for (const [t, tier] of tiers.entries()) {
    if (t > 0 && last) warnings.push(`Escalated to the ${tier} proxy tier after a ${last.verdict} response.`);
    const proxy = tier && pool ? pool.next(tier) : null;
    for (const [p, pick] of picks.entries()) {
      const started = Date.now();
      const left = deadline - started;
      if (left <= 0) break;
      let result: EngineResult;
      try {
        if (proxy) await deps.config.throttle?.wait(host);
        result = await pick.engine.scrape({
          url: request.url,
          headers: request.headers ?? {},
          // keep a quarter of the time for the next engine, so a slow page can still be read without the browser
          timeoutMs: Math.max(1, Math.floor(p < picks.length - 1 ? left * 0.75 : left)),
          skipTlsVerification: request.skipTlsVerification,
          allowPrivateNetworks: deps.config.allowPrivateNetworks,
          maxBytes: deps.config.maxResponseBytes,
          waitFor: request.waitFor,
          mobile: request.mobile,
          actions: request.actions ?? [],
          screenshot: n.screenshot,
          ...(proxy ? { proxy, stealth: true } : {}),
        });
      } catch (err) {
        const e = err instanceof IceCrawlError ? err : new IceCrawlError('TARGET_ERROR', String(err));
        if (FATAL.has(e.code)) throw e;
        if (proxy && pool) pool.report(proxy, false);
        attempts.push({
          engine: pick.engine.name,
          verdict: 'error',
          confidence: 1,
          reasons: [e.code],
          durationMs: Date.now() - started,
          error: e.message,
          ...(tier ? { proxyTier: tier } : {}),
        });
        lastError = e;
        continue;
      }

      if (proxy && pool) pool.report(proxy, true);
      const analyzed = await analyze(pick.engine.name, result, n, deps.config.isolateDocuments ?? true);
      attempts.push({
        engine: analyzed.engine,
        verdict: analyzed.verdict,
        confidence: analyzed.confidence,
        reasons: analyzed.reasons,
        statusCode: result.statusCode,
        durationMs: Date.now() - started,
        ...(tier ? { proxyTier: tier } : {}),
      });
      last = analyzed;
      if (accept(analyzed) || saysClosed(analyzed)) break;
    }
    // only proxy: auto escalates, and only when the page was refused rather than empty or broken
    if (deadline <= Date.now() || !last || accept(last) || request.proxy !== 'auto' || !ESCALATE.has(last.verdict)) break;
  }

  if (!last) throw lastError ?? new IceCrawlError('NO_ENGINE', 'No engine produced a result');
  if (last.engine === 'fetch' && looksLikeAppShell(last.rawHtml, last.markdown)) {
    warnings.push('This page builds its content with JavaScript, and the browser engine is not available, so the result may be missing the real content (job listings, prices). Turn on the browser engine (ICECRAWL_BROWSER=true) to read it.');
  }

  const mode = deps.config.injection ?? 'flag';
  const injection = mode === 'off' ? null : scanForInjection({ html: last.rawHtml, markdown: last.markdown });

  const id = randomUUID();
  const receipt = buildReceipt({
    id,
    requestedUrl: request.url,
    finalUrl: last.result.finalUrl,
    statusCode: last.result.statusCode,
    fetchedAt: (deps.now ?? (() => new Date()))(),
    engineChain: attempts,
    htmlBytes: last.result.body,
    markdown: last.markdown,
    converter: CONVERTER,
    contentType: last.result.contentType,
    screenshot: last.result.screenshot ?? null,
    scan: injection ? summarizeScan(injection) : null,
    options: {
      onlyMainContent: request.onlyMainContent,
      skipTlsVerification: request.skipTlsVerification,
      includeTags: request.includeTags,
      excludeTags: request.excludeTags,
      removeBase64Images: request.removeBase64Images,
    },
  });

  return {
    id,
    requestedUrl: request.url,
    finalUrl: last.result.finalUrl,
    statusCode: last.result.statusCode,
    contentType: last.result.contentType,
    verdict: last.verdict,
    confidence: last.confidence,
    reasons: last.reasons,
    engine: last.engine,
    accepted: last.verdict === 'ok' || (last.verdict === 'uncertain' && !deps.config.strict),
    markdown: last.markdown,
    cleanHtml: last.cleanHtml,
    rawHtml: last.rawHtml,
    links: last.links,
    jobs: n.formats.includes('jobs') ? jobPostingsFromHtml(last.rawHtml, last.result.finalUrl) : [],
    title: last.title,
    description: last.description,
    language: last.language,
    receipt,
    snapshot: { bytes: last.result.body, sha256: sha256Hex(last.result.body) },
    screenshot: last.result.screenshot ?? null,
    actions: last.result.actions ?? null,
    injection,
    quarantined: mode === 'quarantine' && injection?.highest === 'high',
    warnings: [...warnings, ...last.warnings],
  };
}
