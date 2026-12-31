import { describe, expect, it } from 'vitest';
import { refusedHint } from '../src/response';

const run = (...engines: string[]) => ({ receipt: { engineChain: engines.map((engine) => ({ engine })) } }) as never;

describe('what to try after a site refused the request', () => {
  it('suggests the browser only when it was not tried', () => {
    expect(refusedHint(run('fetch'))).toContain('ICECRAWL_BROWSER=true');
    expect(refusedHint(run('playwright', 'fetch'))).not.toContain('ICECRAWL_BROWSER=true');
  });

  it('does not tell a home install to move to a home connection', () => {
    for (const hint of [refusedHint(run('fetch')), refusedHint(run('playwright'))]) {
      expect(hint).toMatch(/if IceCrawl runs on a server or cloud address/i);
      expect(hint).not.toMatch(/^ ?Run IceCrawl on your own computer/);
    }
    expect(refusedHint(run('playwright'))).toContain('if it already does');
  });
});
