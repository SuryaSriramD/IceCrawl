import type { Verdict } from '@icecrawl/core';

export interface ClassifyInput {
  statusCode: number;
  headers: Record<string, string>;
  html: string;
  markdown: string;
  truncated?: boolean;
  unsupportedContentType?: string;
  /** The address asked for and the one the page came from, to spot a redirect to a general listing. */
  requestedUrl?: string;
  finalUrl?: string;
}

export interface Classification {
  verdict: Verdict;
  confidence: number;
  reasons: string[];
}

const CAPTCHA_MARKERS = [
  'g-recaptcha',
  'h-captcha',
  'hcaptcha.com',
  'cf-turnstile',
  'challenges.cloudflare.com',
  'px-captcha',
  'geo.captcha-delivery.com',
];
const CHALLENGE_TITLE =
  /^(just a moment|attention required|access denied|are you a robot|verify you are human|pardon our interruption|one more step)/i;
const JS_REQUIRED = /(enable javascript|javascript is (required|disabled)|requires javascript|turn on javascript)/i;
const SIGN_IN = /\b(sign|log)[\s-]?in\b|\blogin\b|\bauthenticat/i;
const NOT_FOUND = /\b(404|page not found|not found|doesn'?t exist|does not exist|no longer available)\b/i;

/** A page that says it is not there, near its top, on a page of any length (sites render their menus and footers around it). */
const PAGE_GONE = /\bthe page you(?:['’]re| are) looking for (?:(?:doesn['’]?t|does not|no longer) exist|(?:can['’]?t|cannot|could not|couldn['’]t) be found|is (?:no longer available|not available|gone))/i;

/** A job page that says the job is gone, in the body rather than the title. */
// "No Longer Accepting ApplicationsFull-time": a badge can run into the next word, so that wording has no closing \b.
export const JOB_CLOSED = /\b(?:no longer|not) (?:accepting|taking|receiving) (?:any )?(?:more )?applications|\b(?:job|position|role|posting|opening|vacancy) not found\b|\bthis (?:job|position|role|posting|opening|vacancy|listing) (?:is ?n['’]?t|is not|was not|wasn['’]t) (?:available|open|active|found)(?: anymore)?\b|\b(this (job|position|role|posting|requisition|opening|vacancy|listing|job posting) (is |was )?(no longer (available|open|accepting|active|taking)|(has |have )?(been )?(closed|removed|filled|expired|deactivated|archived|unpublished)|not (available|open|active|accepting)( anymore)?)|(job|position|role|posting|requisition|opening|vacancy) (was|has been|is) (removed|closed|filled|expired|deactivated)|(no longer|not) (accepting|taking|receiving) (any )?(more )?applications?|applications? (for this (job|position|role) )?(are|is|have been) (now )?closed|(job|position|role) (you('re| are) looking for )?((doesn'?t|does not) exist|(is|was) (not|no longer) (available|found|open))|the job you requested|(job|position|role|posting) (listing )?(has )?expired|(unfortunately|sorry),? (this|the) (job|position|role)[^.\n]{0,40}(closed|filled|no longer|unavailable))\b/i;

/** Every schema.org JobPosting validThrough on the page is in the past; a list of jobs may hold a few expired ones. */
function jobExpired(html: string, now = Date.now()): boolean {
  const dates = [...html.matchAll(/"validThrough"\s*:\s*"([^"]{8,40})"/g)].map((m) => Date.parse(m[1])).filter(Number.isFinite);
  return dates.length > 0 && dates.every((t) => t < now - 86_400_000);
}

/** What a reader sees: images dropped and links reduced to their text, so long addresses do not push a banner out of reach. */
const visibleText = (markdown: string): string => markdown.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');

/** A job address with an id that ended on a job list or job search without that id, on the same site or another. */
function jobIdLost(requested?: string, final?: string): boolean {
  if (!requested || !final) return false;
  try {
    const a = new URL(requested);
    const b = new URL(final);
    if (!/job|career|position|opening|vacanc|requisition|greenhouse|lever\.co|ashbyhq|workable/i.test(a.hostname + a.pathname)) return false;
    const ids = `${a.pathname}${a.search}`.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22}|\d{4,}/gi)?.filter((x) => !/^(19|20)\d\d$/.test(x)) ?? [];
    if (ids.length === 0 || ids.some((id) => final.includes(id))) return false;
    return /(^|[/_-])(jobs?|careers?|openings?|positions?|vacancies|opportunities|roles|results|search|jobsearch)\/?$/i.test(b.pathname);
  } catch {
    return false;
  }
}

/** A deep address (an id, a long slug) that ended on a shorter one with no id, e.g. /jobs/123456 -> /careers. */
function redirectedToListing(requested?: string, final?: string): boolean {
  if (!requested || !final) return false;
  try {
    const a = new URL(requested);
    const b = new URL(final);
    if (a.hostname.replace(/^www\./, '') !== b.hostname.replace(/^www\./, '') && !b.hostname.endsWith(a.hostname.split('.').slice(-2).join('.'))) return false;
    const segs = (u: URL) => u.pathname.split('/').filter(Boolean);
    const [sa, sb] = [segs(a), segs(b)];
    const hasId = (s: string[]) => s.some((x) => /\d{4,}|^[0-9a-f]{8}-[0-9a-f]{4}-|^R-?\d+/i.test(x)) || s.length >= 3;
    const jobby = /\b(jobs?|careers?|positions?|openings?|vacanc|requisition)/i;
    return jobby.test(a.pathname) && hasId(sa) && !hasId(sb) && sb.length < sa.length && `${a.pathname}`.replace(/\/$/, '') !== b.pathname.replace(/\/$/, '');
  } catch {
    return false;
  }
}

const result = (verdict: Verdict, confidence: number, ...reasons: string[]): Classification => ({
  verdict,
  confidence,
  reasons,
});

function titleOf(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

function firstHeading(markdown: string): string {
  const m = /^#{1,3}\s+(.+)$/m.exec(markdown);
  return m ? m[1].trim() : '';
}

export function classify(i: ClassifyInput): Classification {
  if (i.unsupportedContentType) {
    return result('error', 0.95, `unsupported_content_type:${i.unsupportedContentType}`);
  }
  if (i.truncated) return result('truncated', 0.9, 'body_shorter_than_content_length');

  const status = i.statusCode;
  if (i.headers['cf-mitigated'] === 'challenge') return result('blocked', 0.98, 'cf_mitigated_challenge');
  if (status === 401) return result('login_wall', 0.9, 'http_401');
  if (status === 429) return result('blocked', 0.95, 'http_429');
  if (status === 403) return result('blocked', 0.85, 'http_403');
  if (status >= 400) return result('error', 0.95, `http_${status}`);

  const lowerHtml = i.html.toLowerCase();
  const text = i.markdown.trim();
  const len = text.length;
  const title = titleOf(i.html);

  if (CHALLENGE_TITLE.test(title)) return result('blocked', 0.95, `challenge_title:${title.toLowerCase()}`);

  const marker = CAPTCHA_MARKERS.find((m) => lowerHtml.includes(m));
  if (marker && len < 800) return result('captcha', 0.95, `captcha_widget:${marker}`);
  if (/verify you are human|checking your browser/i.test(text) && len < 800) {
    return result('captcha', 0.9, 'human_verification_text');
  }

  if (JS_REQUIRED.test(i.html) && len < 300) return result('empty', 0.85, 'js_required');
  const hasPasswordField = /<input[^>]+type=["']?password/i.test(i.html);
  if (hasPasswordField && len < 600) {
    return result('login_wall', 0.85, 'password_form_without_content');
  }
  // a sign-in page that also carries a footer, cookie notice and the like is longer than 600 characters: the page
  // title or its top heading says it is a sign-in page and there is a password field, but no article
  if (hasPasswordField && len < 2500 && (SIGN_IN.test(title) || SIGN_IN.test(firstHeading(text)))) {
    return result('login_wall', 0.85, 'sign_in_page_with_password_form');
  }
  if (len < 20) return result('empty', 0.9, 'no_text_content');

  if ((NOT_FOUND.test(title) || NOT_FOUND.test(firstHeading(text))) && len < 1500) {
    return result('soft_404', 0.8, 'not_found_wording_on_short_page');
  }
  // a closed-job banner can sit above a still-rendered description, so a match near the top counts on longer pages too
  const visible = visibleText(text).trim();
  if (JOB_CLOSED.test(visible.length < 6000 ? visible : visible.slice(0, 800))) return result('soft_404', 0.8, 'job_closed_wording');
  if (PAGE_GONE.test(visible.slice(0, 800))) return result('soft_404', 0.8, 'not_found_wording');
  if (jobExpired(i.html)) return result('soft_404', 0.75, 'job_valid_through_passed');
  if (i.finalUrl && /[?&]error=true\b/.test(i.finalUrl) && /greenhouse\.io/.test(i.finalUrl)) return result('soft_404', 0.85, 'greenhouse_closed_job_redirect');
  if (i.finalUrl && /[?&]not_found=true\b/i.test(i.finalUrl)) return result('soft_404', 0.9, 'not_found_redirect');
  // Internshala answers a closed or invalid job with only an "apply to more jobs" link tagged job_detail_invalid_page
  if (/[?&;]utm_source=job_detail_invalid_page\b/i.test(i.html)) return result('soft_404', 0.85, 'invalid_job_page_link');
  if (redirectedToListing(i.requestedUrl, i.finalUrl) || jobIdLost(i.requestedUrl, i.finalUrl)) return result('soft_404', 0.75, 'redirected_to_listing_page');
  if (i.html.length > 50_000 && len < 200) return result('uncertain', 0.6, 'low_text_ratio');

  return result('ok', len >= 500 ? 0.95 : 0.8);
}
