export interface Contacts {
  emails: string[];
  phones: string[];
  socials: Record<string, string>;
}

const EMAIL = /[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,4}/gi;
/** File names like logo@2x.png look like addresses. */
const NOT_A_TLD = /^(png|jpe?g|gif|webp|avif|svg|ico|css|js|mjs|woff2?|ttf|pdf|mp4)$/;
const PLACEHOLDER = /(^|[@.])(example|domain|yourdomain|yoursite|yourcompany|mysite|sentry|sentry-next|wixpress)\.[a-z.]+$|\.temp\.domains$|^(your|you|name|user|username|email|someone)@/;

const SOCIAL: Array<[string, RegExp]> = [
  ['linkedin', /^https?:\/\/([a-z]+\.)?linkedin\.com\/(company|in|school)\/[^/?#]+/i],
  ['facebook', /^https?:\/\/([a-z-]+\.)?facebook\.com\/(?:profile\.php\?id=\d+|people\/[^/?#]+\/\d+|(?!profile\.php|people\b|sharer|share|dialog|plugins|tr\b|login|policies|privacy|hashtag)[^/?#]+)/i],
  ['instagram', /^https?:\/\/(www\.)?instagram\.com\/(?!p\/|reel\/|explore|accounts)[^/?#]+/i],
  ['x', /^https?:\/\/(www\.)?(twitter|x)\.com\/(?!intent|share|home|search|hashtag|i\/)[^/?#]+/i],
  ['youtube', /^https?:\/\/(www\.)?youtube\.com\/(@|c\/|channel\/|user\/)[^/?#]+/i],
];

function cleanEmail(raw: string): string | null {
  const email = raw.toLowerCase().replace(/^(%20)+/, '').replace(/^[.%+-]+/, '');
  const tld = email.slice(email.lastIndexOf('.') + 1);
  return /^[^@]+@/.test(email) && /^[a-z]{2,24}$/.test(tld) && !NOT_A_TLD.test(tld) && !PLACEHOLDER.test(email) ? email : null;
}

function cleanPhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15 || /^(\d)\1+$/.test(digits)) return null;
  if (!raw.trim().startsWith('+')) return digits;
  // India and North America have ten digits after the country code; more means the match ran into the next number on the page
  return `+${/^(?:91|1)\d{10}/.exec(digits)?.[0] ?? digits}`;
}

/** The last ten digits identify a number written with and without its country code; the full form wins. */
export function uniquePhones(phones: readonly string[]): string[] {
  const out = new Map<string, string>();
  for (const p of phones) {
    const key = p.replace(/\D/g, '').slice(-10);
    if (!out.has(key) || (p.startsWith('+') && !out.get(key)?.startsWith('+'))) out.set(key, p);
  }
  return [...out.values()];
}

/**
 * Contact details in a page. `markdown` is the whole page (mailto: and tel: links included), `html` is only read for
 * schema.org fields. A number in running text counts only in international form (+..), because prices, dates and ids
 * look like local numbers.
 */
export function findContacts(page: { markdown: string; html: string; links: readonly string[] }): Contacts {
  const md = page.markdown.replace(/\\([_*.+()-])/g, '$1');
  const schema = (field: string) => [...page.html.matchAll(new RegExp(`"${field}"\\s*:\\s*"([^"]{5,80})"`, 'g'))].map((m) => m[1].replace(/^mailto:/, ''));

  const emails = new Set<string>();
  for (const raw of [...schema('email'), ...(md.match(EMAIL) ?? [])]) {
    const email = cleanEmail(raw);
    if (email) emails.add(email);
  }

  const found = [
    ...[...md.matchAll(/tel:([+\d().\s%-]{6,30})/gi)].map((m) => m[1].replace(/%20/g, ' ').replace(/%2B/gi, '+')),
    ...schema('telephone'),
    ...(md.match(/\+\d[\d ().-]{6,18}\d/g) ?? []),
  ];
  const phones = uniquePhones(found.map(cleanPhone).filter((p) => p !== null));

  const socials: Record<string, string> = {};
  for (const [name, pattern] of SOCIAL) {
    const hit = page.links.map((l) => pattern.exec(l)?.[0]).find(Boolean);
    if (hit) socials[name] = hit;
  }
  return { emails: [...emails].slice(0, 10), phones: phones.slice(0, 10), socials };
}
