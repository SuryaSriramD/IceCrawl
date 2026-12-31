import { describe, expect, it } from 'vitest';
import { locationTerms, placeIn, queryTerms } from '../src/routes/job-board';
import { minYears, workdayDate } from '../src/jobs/careers';
import { classify } from '@icecrawl/trust';

describe('job search filters', () => {
  it('expands a country and city aliases', () => {
    expect(locationTerms('India')).toContain('bengaluru');
    expect(locationTerms('Bangalore')).toContain('bengaluru');
    expect(locationTerms('Paris')).toEqual(['paris']);
  });
  it('matches places on whole words, so India is not Indiana', () => {
    expect(locationTerms('India').some((t) => placeIn('Indiana - Indianapolis', t))).toBe(false);
    expect(locationTerms('India').some((t) => placeIn('Bengaluru, Karnataka, India', t))).toBe(true);
    expect(locationTerms('India').some((t) => placeIn('IN-KA-Bangalore', t))).toBe(true);
    expect(placeIn('Remote (India)', 'india')).toBe(true);
    expect(placeIn('San Francisco, CA', 'san francisco')).toBe(true);
  });
  it('keeps quoted phrases together', () => {
    expect(queryTerms('"machine learning" engineer')).toEqual(['machine learning', 'engineer']);
  });
  it('reads the years of experience asked, taking a lower "or" alternative', () => {
    expect(minYears('3-5 years of experience, or 2+ years in Go')).toBe(2);
    expect(minYears('freshers welcome')).toBeUndefined();
  });
});

describe('closed job pages', () => {
  const base = { statusCode: 200, headers: {}, html: '<html><title>Job</title></html>' };
  it('flags closed-job wording', () => {
    const md = '# Software Engineer\n\nThis job is no longer available. Browse other roles.';
    expect(classify({ ...base, markdown: md }).verdict).toBe('soft_404');
  });
  it("flags Amazon's wording and a Greenhouse closed-job redirect", () => {
    const md = "# Jobs\n\nThe job you're looking for is not available. Search again. " + 'Amazon. '.repeat(20);
    expect(classify({ ...base, markdown: md }).verdict).toBe('soft_404');
    const g = classify({ ...base, markdown: 'Open roles. '.repeat(40), finalUrl: 'https://boards.greenhouse.io/acme?error=true' });
    expect(g.verdict).toBe('soft_404');
  });
  it('flags a redirect from a job to the careers page', () => {
    const md = 'Open roles at Stripe. '.repeat(20);
    const c = classify({ ...base, markdown: md, requestedUrl: 'https://stripe.com/jobs/listing/engineer/5551234', finalUrl: 'https://stripe.com/jobs' });
    expect(c.verdict).toBe('soft_404');
  });
  it('leaves a live job page alone', () => {
    const md = 'Software Engineer. '.repeat(40);
    expect(classify({ ...base, markdown: md, requestedUrl: 'https://x.com/jobs/123456', finalUrl: 'https://x.com/jobs/123456' }).verdict).toBe('ok');
  });
});

describe('workday dates', () => {
  it('turns relative text into a date', () => {
    const now = new Date('2026-12-17T00:00:00Z');
    expect(workdayDate('Posted 2 Days Ago', now)).toBe('2026-12-15T00:00:00.000Z');
    expect(workdayDate('Posted 30+ Days Ago', now)).toBe('2026-11-17T00:00:00.000Z');
    expect(workdayDate('Posted Today', now)).toBe('2026-12-17T00:00:00.000Z');
  });
});
