import { ERROR_STATUS, VERDICT_ERROR_CODE, type SupportedFormat, type TrustBlock, type Verdict } from '@icecrawl/core';
import type { ScrapeRun } from '@icecrawl/scraper';

const dataUri = (mime: string, bytes: Uint8Array) => `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;

/**
 * What to try next when a site refused the request: it is usually the address, not the code.
 * IceCrawl cannot tell whether it runs on a home connection, so the hint covers both cases, and it only
 * suggests the browser engine when the browser was not already tried.
 */
export function refusedHint(run: Pick<ScrapeRun, 'receipt'>): string {
  const browserTried = run.receipt.engineChain.some((a) => a.engine === 'playwright');
  return browserTried
    ? ' The site refused both the plain fetch and the browser. If IceCrawl runs on a server or cloud address, running it on your own computer (home connection) may help; if it already does, the site is refusing automated readers: route it through your own proxies with ICECRAWL_PROXIES_ENHANCED (docs/stealth.md) or read the page another way.'
    : ' Many sites (job boards, retailers, social networks) refuse requests from servers and cloud addresses, and many need a real browser. Turn on the browser engine (ICECRAWL_BROWSER=true); if IceCrawl runs on a server or cloud address, run it on your own computer, where it uses your home connection, or route it through your own proxies with ICECRAWL_PROXIES_ENHANCED (docs/stealth.md).';
}

export function buildResponse(run: ScrapeRun, formats: SupportedFormat[]): { status: number; payload: Record<string, unknown> } {
  const trust: TrustBlock = {
    verdict: run.verdict,
    confidence: run.confidence,
    reasons: run.reasons,
    receiptId: run.id,
    engine: run.engine,
    ...(run.injection ? { injection: run.injection } : {}),
  };

  if (run.accepted && run.quarantined) {
    const rules = [...new Set(run.injection?.findings.filter((f) => f.severity === 'high').map((f) => f.rule) ?? [])];
    return {
      status: ERROR_STATUS.INJECTION_SUSPECTED,
      payload: {
        success: false,
        code: 'INJECTION_SUSPECTED',
        error: `Content withheld: the page appears to contain a prompt-injection attempt (${rules.join(', ') || 'high severity'}). The scrape and its receipt are stored for review.`,
        trust,
      },
    };
  }

  if (!run.accepted) {
    const code = VERDICT_ERROR_CODE[run.verdict as Exclude<Verdict, 'ok'>];
    return {
      status: ERROR_STATUS[code],
      payload: {
        success: false,
        code,
        error: `Scrape was not trustworthy: ${run.verdict} (${run.reasons.join(', ')})${run.verdict === 'blocked' || run.verdict === 'captcha' ? refusedHint(run) : ''}`,
        trust,
      },
    };
  }

  const warnings = [...run.warnings];
  const data: Record<string, unknown> = {};
  if (formats.includes('markdown')) data.markdown = run.markdown;
  if (formats.includes('html')) data.html = run.cleanHtml;
  if (formats.includes('rawHtml')) data.rawHtml = run.rawHtml;
  if (formats.includes('links')) data.links = run.links;
  if (formats.includes('jobs')) data.jobs = run.jobs;
  if (formats.includes('screenshot')) {
    if (run.screenshot) data.screenshot = dataUri('image/png', run.screenshot);
    else warnings.push('A screenshot was requested but the engine did not produce one.');
  }
  if (run.actions) {
    data.actions = {
      screenshots: run.actions.screenshots.map((b) => dataUri('image/png', b)),
      scrapes: run.actions.scrapes,
      javascriptReturns: run.actions.javascriptReturns,
      pdfs: run.actions.pdfs.map((b) => Buffer.from(b).toString('base64')),
    };
  }
  // Firecrawl's schema types these as strings: leave them out when the page has none instead of sending null.
  data.metadata = {
    ...(run.title ? { title: run.title } : {}),
    ...(run.description ? { description: run.description } : {}),
    ...(run.language ? { language: run.language } : {}),
    sourceURL: run.requestedUrl,
    url: run.finalUrl,
    statusCode: run.statusCode,
    contentType: run.contentType,
    scrapeId: run.id,
  };
  if (warnings.length > 0) data.warning = warnings.join(' ');
  data.trust = trust;
  return { status: 200, payload: { success: true, data } };
}
