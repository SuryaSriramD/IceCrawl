import { z } from 'zod/v4';
import { IceCrawlError } from '@icecrawl/core';
import { eachInput } from './read';
import type { Actor } from './types';

/** List prices in Firecrawl credits; a search or lookup that finds nothing is free. */
const SEARCH_CREDITS = 8;
const EMAIL_CREDITS = 4;
const FREE_MAIL = /@(gmail|googlemail|yahoo|ymail|outlook|hotmail|live|icloud|me|proton|protonmail|aol|rediffmail|zoho)\.[a-z.]+$/i;

const input = z
  .object({
    companies: z.array(z.string().trim().toLowerCase().regex(/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/, 'must be a company domain such as example.com')).min(1).max(50).describe('Domains of the companies, e.g. "example.com".'),
    titles: z.array(z.string().trim().min(2).max(100)).min(1).max(10).describe('Job titles of the people to find, e.g. "Backend Engineer", "Engineering Manager".'),
    location: z.string().trim().min(2).max(100).optional().describe('City or country the people are in.'),
    maxPerCompany: z.number().int().min(1).max(10).default(3),
    emails: z.boolean().default(true).describe('Look up the work email of every person found.'),
    maxCredits: z.number().int().min(SEARCH_CREDITS).max(2000).default(100).describe(`Stop before the run spends more Firecrawl credits than this. About ${SEARCH_CREDITS} per company and ${EMAIL_CREDITS} per email found.`),
  })
  .strict();

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export const referralsActor: Actor<typeof input> = {
  name: 'referrals',
  title: 'People at companies, with work emails',
  description:
    'Finds people by job title at the companies you name and looks up their verified work email: name, title, company, location, LinkedIn address, email. Made for asking a few people for a job referral. Uses licensed data providers through your own Firecrawl key and SPENDS its credits, up to maxCredits per run. LinkedIn is not opened.',
  input,
  maxItems: (i) => i.companies.length * i.maxPerCompany,
  async run(ctx, i) {
    const { lookup } = ctx.deps;
    if (!lookup) throw new IceCrawlError('NOT_IMPLEMENTED', 'This actor needs a Firecrawl API key. Set ICECRAWL_FIRECRAWL_API_KEY (docs/actors.md).');
    let spent = 0;
    let outOfBudget = false;
    let peopleFound = 0;
    let emailsFound = 0;
    const notes = new Set<string>();

    /** Null when the call could go over the limit. A failed call counts in full, because it may have been charged. */
    const paid = async (price: number, provider: string, capability: string, options: Record<string, unknown>) => {
      if (spent + price > i.maxCredits) {
        outOfBudget = true;
        return null;
      }
      spent += price;
      const r = await lookup(ctx.job.id, provider, capability, options);
      spent += (r.credits ?? price) - price;
      return r.data;
    };

    const summary = await eachInput(ctx, i.companies, async (domain) => {
      if (outOfBudget) return;
      const found = await paid(SEARCH_CREDITS, 'rocketreach', 'people/search', { company_domain: [domain], current_title: i.titles, ...(i.location ? { geo: [i.location] } : {}), page_size: i.maxPerCompany });
      if (!found) return;
      if (!Array.isArray(found.results)) throw new IceCrawlError('EXTRACTION_FAILED', 'the people search answered in an unknown format');
      for (const p of (found.results as Array<Record<string, unknown>>).slice(0, i.maxPerCompany)) {
        const name = str(p.name);
        if (!name || !(await ctx.active())) continue;
        peopleFound++;
        let email: string | undefined;
        let emailStatus = 'not looked up';
        if (i.emails) {
          try {
            const r = await paid(EMAIL_CREDITS, 'enrow', 'people/email-find', { fullname: name, company_domain: domain });
            const address = r?.qualification === 'valid' ? str(r.email) : undefined;
            // a private mailbox is not a work contact
            email = address && !FREE_MAIL.test(address) ? address.toLowerCase() : undefined;
            if (r) emailStatus = email ? 'verified' : 'not found';
          } catch (err) {
            if (!(err instanceof IceCrawlError)) throw err;
            emailStatus = 'lookup failed';
            notes.add(`An email lookup failed: ${err.message}.`);
          }
        }
        if (email) emailsFound++;
        await ctx.push(`${domain}|${String(p.id ?? p.linkedin_url ?? name)}`, { name, title: str(p.current_title), company: str(p.current_employer) ?? domain, companyDomain: domain, location: str(p.location), email, emailStatus, linkedin: str(p.linkedin_url) });
      }
    });
    if (outOfBudget) notes.add(`Stopped looking up at the limit of ${i.maxCredits} credits (maxCredits).`);
    return { stats: { ...summary.stats, peopleFound, emailsFound, creditsSpent: spent }, warnings: [...summary.warnings, ...notes] };
  },
};
