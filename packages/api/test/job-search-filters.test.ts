import { describe, expect, it } from 'vitest';
import { locationTerms, queryTerms } from '../src/routes/job-board';
import { minYears } from '../src/jobs/careers';
import { classify } from '@icecrawl/trust';

describe('job search filters', () => {
  it('expands a country and city aliases', () => {
    expect(locationTerms('India')).toContain('bengaluru');
    expect(locationTerms('Bangalore')).toContain('bengaluru');
    expect(locationTerms('Paris')).toEqual(['paris']);
  });
  it('keeps quoted phrases together', () => {
    expect(queryTerms('"machine learning" engineer')).toEqual(['machine learning', 'engineer']);
  });
  it('reads the smallest years of experience', () => {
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
