import { describe, expect, it } from 'vitest';
import { classify, type ClassifyInput } from '../src';

const longText = 'This is real article content about a real topic. '.repeat(30);

function input(over: Partial<ClassifyInput>): ClassifyInput {
  return {
    statusCode: 200,
    headers: {},
    html: `<html><head><title>A Real Page</title></head><body><p>${longText}</p></body></html>`,
    markdown: longText,
    ...over,
  };
}

describe('classify', () => {
  it.each([
    'Sorry, this position has been filled.',
    'Applications for this role are now closed.',
    'We are no longer accepting any more applications for this job.',
    'This job posting has expired.',
  ])('flags closed-job wording: %s', (line) => {
    const c = classify(input({ markdown: `${line}\n\n${longText}` }));
    expect(c.verdict).toBe('soft_404');
    expect(c.reasons).toContain('job_closed_wording');
  });

  it('flags a job whose schema.org validThrough has passed, and not one still open', () => {
    const page = (d: string) => `<html><head><title>Engineer</title><script type="application/ld+json">{"@type":"JobPosting","validThrough":"${d}"}</script></head><body>${longText}</body></html>`;
    expect(classify(input({ html: page('2020-01-01T00:00:00Z') })).reasons).toContain('job_valid_through_passed');
    expect(classify(input({ html: page('2099-01-01T00:00:00Z') })).verdict).toBe('ok');
  });

  it('accepts a normal page with high confidence', () => {
    const c = classify(input({}));
    expect(c.verdict).toBe('ok');
    expect(c.confidence).toBeGreaterThanOrEqual(0.9);
  });

  it.each([
    ['429 is blocked', { statusCode: 429 }, 'blocked', 'http_429'],
    ['403 is blocked', { statusCode: 403 }, 'blocked', 'http_403'],
    ['401 is login_wall', { statusCode: 401 }, 'login_wall', 'http_401'],
    ['404 is error', { statusCode: 404 }, 'error', 'http_404'],
    ['503 is error', { statusCode: 503 }, 'error', 'http_503'],
    ['cloudflare challenge header', { headers: { 'cf-mitigated': 'challenge' } }, 'blocked', 'cf_mitigated_challenge'],
    ['truncated body', { truncated: true }, 'truncated', 'body_shorter_than_content_length'],
    ['binary content type', { unsupportedContentType: 'application/zip' }, 'error', 'unsupported_content_type:application/zip'],
  ] as const)('%s', (_name, over, verdict, reason) => {
    const c = classify(input(over as Partial<ClassifyInput>));
    expect(c.verdict).toBe(verdict);
    expect(c.reasons).toContain(reason);
  });

  it('flags a "Just a moment..." challenge page as blocked', () => {
    const c = classify(
      input({ html: '<html><head><title>Just a moment...</title></head><body>x</body></html>', markdown: 'Checking' }),
    );
    expect(c.verdict).toBe('blocked');
  });

  it('flags a short page with a reCAPTCHA widget as captcha', () => {
    const c = classify(
      input({
        html: '<html><body><div class="g-recaptcha" data-sitekey="k"></div></body></html>',
        markdown: 'Please confirm',
      }),
    );
    expect(c.verdict).toBe('captcha');
    expect(c.reasons[0]).toContain('g-recaptcha');
  });

  it('does not flag a long page that merely embeds a captcha widget', () => {
    const c = classify(input({ html: `<html><body><div class="h-captcha"></div><p>${longText}</p></body></html>` }));
    expect(c.verdict).toBe('ok');
  });

  it('flags "verify you are human" text on a short page as captcha', () => {
    const c = classify(input({ html: '<html><body>x</body></html>', markdown: 'Please verify you are human to continue.' }));
    expect(c.verdict).toBe('captcha');
  });

  it('flags a JavaScript-required shell as empty', () => {
    const c = classify(
      input({ html: '<html><body><noscript>Please enable JavaScript to continue.</noscript></body></html>', markdown: 'Please enable JavaScript to continue.' }),
    );
    expect(c.verdict).toBe('empty');
    expect(c.reasons).toContain('js_required');
  });

  it('flags a password form without content as login_wall', () => {
    const c = classify(
      input({
        html: '<html><body><form><input type="password" name="p"></form></body></html>',
        markdown: 'Sign in to your account to continue reading.',
      }),
    );
    expect(c.verdict).toBe('login_wall');
  });

  it('flags a near-empty page as empty', () => {
    expect(classify(input({ markdown: '   hi  ' })).verdict).toBe('empty');
  });

  it('flags a 200 page that says "Page not found" as soft_404', () => {
    const c = classify(
      input({
        html: '<html><head><title>Page not found</title></head><body><h1>Page not found</h1></body></html>',
        markdown: '# Page not found\n\nSorry, we could not find that page. Try the home page instead.',
      }),
    );
    expect(c.verdict).toBe('soft_404');
  });

  it('does not call a long article that mentions "not found" a soft 404', () => {
    const c = classify(input({ markdown: `${longText} The file was not found. ${longText}${longText}` }));
    expect(c.verdict).toBe('ok');
  });

  it('flags a huge document with almost no text as uncertain', () => {
    const c = classify(
      input({
        html: `<html><body><p>This page has some text.</p><!--${'x'.repeat(60000)}--></body></html>`,
        markdown: 'This page has some text.',
      }),
    );
    expect(c.verdict).toBe('uncertain');
  });

  it('lowers confidence for short but valid pages', () => {
    const c = classify(input({ markdown: 'A short but legitimate page with some words in it.' }));
    expect(c.verdict).toBe('ok');
    expect(c.confidence).toBeLessThan(0.9);
  });
});

describe('closed jobs seen by the daily feed', () => {
  const job = (requestedUrl: string, finalUrl: string) => classify(input({ requestedUrl, finalUrl }));

  it('reads the notice when a badge runs into it, or long links stand before it', () => {
    expect(classify(input({ markdown: `No Longer Accepting ApplicationsFull-time\n\n${longText}` })).reasons).toContain('job_closed_wording');
    const banner = `[![Promo](https://x.example/${'a'.repeat(500)}.png)](https://x.example/?utm_source=${'b'.repeat(500)})`;
    expect(classify(input({ markdown: `${banner}\n\nApplications are closed\n\n${longText.repeat(6)}` })).reasons).toContain('job_closed_wording');
  });

  it('flags a not_found redirect and a job that ended on a job search', () => {
    expect(job('https://apply.workable.com/acme/j/ABC123/', 'https://apply.workable.com/acme/?not_found=true').reasons).toContain('not_found_redirect');
    expect(job('https://boards.greenhouse.io/acme/jobs/7654321', 'https://www.acme.example/careers/search').reasons).toContain('redirected_to_listing_page');
  });

  it.each([
    ['https://www.linkedin.com/jobs/view/4123456789', 'https://in.linkedin.com/jobs/view/engineer-at-acme-4123456789'],
    ['https://boards.greenhouse.io/acme/jobs/7654321', 'https://www.acme.example/careers/jobs?gh_jid=7654321'],
    ['https://acme.example/careers/2026', 'https://jobs.other.example/careers'],
  ])('leaves %s alone', (from, to) => {
    expect(job(from, to).verdict).toBe('ok');
  });

  it.each([
    'Job not found',
    "This job isn't available anymore",
    'This job isn’t available',
    'Sorry, this job was removed',
    'Applications are closed for this job',
  ])('flags newer closed-job wording: %s', (line) => {
    expect(classify(input({ markdown: `${line}\n\n${longText}` })).verdict).toBe('soft_404');
  });

  it('flags a "page you are looking for doesn\'t exist" notice near the top of a long page', () => {
    const c = classify(input({ markdown: `Menu\n\nThe page you are looking for doesn't exist.\n\n${longText.repeat(6)}` }));
    expect(c.reasons).toContain('not_found_wording');
  });

  it('flags an Internshala page that only offers more jobs from an invalid job link', () => {
    const html = `<html><head><title>Internship</title></head><body><a href="https://internshala.com/jobs/?utm_source=job_detail_invalid_page">Apply to more jobs</a><p>${longText}</p></body></html>`;
    expect(classify(input({ html })).reasons).toContain('invalid_job_page_link');
  });

  it('leaves a live job that says the role is found in the description alone', () => {
    expect(classify(input({ markdown: `Software Engineer\n\nThis role is a great fit for people who found startups before.\n\n${longText}` })).verdict).toBe('ok');
  });

  it('does not call a job list closed because one of its jobs expired', () => {
    const html = `<title>Jobs</title><script>[{"validThrough":"2020-01-01"},{"validThrough":"2099-01-01"}]</script>${longText}`;
    expect(classify(input({ html })).verdict).toBe('ok');
  });
});
