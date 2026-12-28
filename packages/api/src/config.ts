import { parseProxyList } from '@icecrawl/engines';

export interface LlmSettings {
  provider: 'openai' | 'anthropic';
  model: string;
  apiKey?: string;
  baseUrl?: string;
  timeoutMs: number;
}

function nonNegativeInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer (got "${raw}")`);
  return n;
}

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

function loadAdminToken(env: NodeJS.ProcessEnv): string | undefined {
  const token = env.ICECRAWL_ADMIN_TOKEN || undefined;
  if (token !== undefined && token.length < 16) throw new Error('ICECRAWL_ADMIN_TOKEN must be at least 16 characters');
  return token;
}

function loadLogLevel(env: NodeJS.ProcessEnv): LogLevel {
  const level = env.ICECRAWL_LOG_LEVEL || 'info';
  if (!(LOG_LEVELS as readonly string[]).includes(level)) {
    throw new Error(`ICECRAWL_LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')} (got "${level}")`);
  }
  return level as LogLevel;
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer (got "${raw}")`);
  return n;
}

function loadLlm(env: NodeJS.ProcessEnv): LlmSettings | null {
  const provider = env.ICECRAWL_LLM_PROVIDER;
  if (!provider) return null;
  if (provider !== 'openai' && provider !== 'anthropic') {
    throw new Error(`ICECRAWL_LLM_PROVIDER must be openai or anthropic (got "${provider}")`);
  }
  const model = env.ICECRAWL_LLM_MODEL;
  if (!model) throw new Error('ICECRAWL_LLM_MODEL is required when ICECRAWL_LLM_PROVIDER is set');
  const apiKey = env.ICECRAWL_LLM_API_KEY || undefined;
  const baseUrl = env.ICECRAWL_LLM_BASE_URL || undefined;
  if (!apiKey && !(provider === 'openai' && baseUrl)) {
    throw new Error('ICECRAWL_LLM_API_KEY is required (only an OpenAI-compatible server with ICECRAWL_LLM_BASE_URL may omit it)');
  }
  return { provider, model, ...(apiKey ? { apiKey } : {}), ...(baseUrl ? { baseUrl } : {}), timeoutMs: positiveInt(env, 'ICECRAWL_LLM_TIMEOUT_MS', 120_000) };
}

function loadSearxngUrl(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.ICECRAWL_SEARXNG_URL;
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:' || u.protocol === 'https:') return raw;
  } catch {
    // falls through to the error below
  }
  throw new Error(`ICECRAWL_SEARXNG_URL must be an http(s) URL (got "${raw}")`);
}

export interface AppConfig {
  port: number;
  databaseUrl: string;
  redisUrl: string;
  queuePrefix: string;
  snapshotDir: string;
  useAuth: boolean;
  allowPrivateNetworks: boolean;
  strict: boolean;
  injection: 'off' | 'flag' | 'quarantine';
  maxResponseBytes: number;
  browserEnabled: boolean;
  preferBrowser: boolean;
  browserConcurrency: number;
  browserNoSandbox: boolean;
  signingKeyFile: string;
  /** A signing key (PEM, plain or base64) given directly, for hosts without a persistent disk; wins over the file. */
  signingKey?: string;
  /** The webhook signing secret given directly; wins over the file. */
  webhookSecret?: string;
  webhookSecretFile: string;
  runWorker: boolean;
  workerConcurrency: number;
  scrapeMaxAttempts: number;
  jobTtlHours: number;
  jobPageBytes: number;
  maxCrawlLimit: number;
  allowIgnoreRobots: boolean;
  publicUrl?: string;
  llm: LlmSettings | null;
  llmMaxInputChars: number;
  llmMaxOutputTokens: number;
  searxngUrl?: string;
  /** Pays for the lookups of the referrals actor. */
  firecrawlApiKey?: string;
  searchMaxScrape: number;
  maxUploadBytes: number;
  /** Whether POST /v2/interact/{id}/execute may run code (node only). Off unless the operator turns it on. */
  interactCode: boolean;
  interactMaxSessions: number;
  monitorMinIntervalMinutes: number;
  monitorMaxPages: number;
  /** JSON file describing external data providers for the index; undefined when not configured. */
  providersFile?: string;
  dashboard: boolean;
  /** The secret for key management in the dashboard (POST /admin/keys); key management is off when unset. */
  adminToken?: string;
  /** ICECRAWL_ADMIN_OPEN=true: key management in the dashboard needs no token (use only when the port is not reachable by others). */
  adminOpen: boolean;
  /** Operator proxy pools (http(s) URLs); empty when not configured. */
  proxiesEnhanced: string[];
  proxiesStealth: string[];
  /** Minimum time between requests to one host through a pool proxy; 0 turns the pacing off. */
  proxyDomainIntervalMs: number;
  extractMaxPages: number;
  rateLimitPerMinute: number;
  jobMaxRuntimeHours: number;
  logLevel: LogLevel;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const injection = env.ICECRAWL_INJECTION || 'flag';
  if (injection !== 'off' && injection !== 'flag' && injection !== 'quarantine') {
    throw new Error(`ICECRAWL_INJECTION must be off, flag or quarantine (got "${injection}")`);
  }
  return {
    port: Number(env.PORT ?? 3002),
    databaseUrl: env.DATABASE_URL ?? 'postgres://icecrawl:icecrawl@localhost:5432/icecrawl',
    redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',
    queuePrefix: env.ICECRAWL_QUEUE_PREFIX ?? 'icecrawl',
    snapshotDir: env.ICECRAWL_SNAPSHOT_DIR ?? './data/snapshots',
    useAuth: env.ICECRAWL_USE_AUTH !== 'false',
    allowPrivateNetworks: env.ICECRAWL_ALLOW_PRIVATE_NETWORKS === 'true',
    strict: env.ICECRAWL_STRICT === 'true',
    injection,
    maxResponseBytes: Number(env.ICECRAWL_MAX_RESPONSE_BYTES ?? 10 * 1024 * 1024),
    browserEnabled: env.ICECRAWL_BROWSER !== 'false',
    preferBrowser: env.ICECRAWL_PREFER_BROWSER !== 'false',
    browserConcurrency: Number(env.ICECRAWL_BROWSER_CONCURRENCY ?? 4),
    browserNoSandbox: env.ICECRAWL_BROWSER_NO_SANDBOX === 'true',
    signingKeyFile: env.ICECRAWL_SIGNING_KEY_FILE ?? './data/signing-key.pem',
    signingKey: env.ICECRAWL_SIGNING_KEY || undefined,
    webhookSecret: env.ICECRAWL_WEBHOOK_SECRET || undefined,
    webhookSecretFile: env.ICECRAWL_WEBHOOK_SECRET_FILE ?? './data/webhook-secret',
    runWorker: env.ICECRAWL_RUN_WORKER !== 'false',
    workerConcurrency: Number(env.ICECRAWL_WORKER_CONCURRENCY ?? 8),
    scrapeMaxAttempts: Number(env.ICECRAWL_SCRAPE_MAX_ATTEMPTS ?? 3),
    jobTtlHours: Number(env.ICECRAWL_JOB_TTL_HOURS ?? 24),
    jobPageBytes: Number(env.ICECRAWL_JOB_PAGE_BYTES ?? 10 * 1024 * 1024),
    maxCrawlLimit: Number(env.ICECRAWL_MAX_CRAWL_LIMIT ?? 100_000),
    allowIgnoreRobots: env.ICECRAWL_ALLOW_IGNORE_ROBOTS === 'true',
    publicUrl: env.ICECRAWL_PUBLIC_URL || env.RENDER_EXTERNAL_URL || undefined,
    llm: loadLlm(env),
    llmMaxInputChars: positiveInt(env, 'ICECRAWL_LLM_MAX_INPUT_CHARS', 100_000),
    llmMaxOutputTokens: positiveInt(env, 'ICECRAWL_LLM_MAX_OUTPUT_TOKENS', 4096),
    searxngUrl: loadSearxngUrl(env),
    firecrawlApiKey: env.ICECRAWL_FIRECRAWL_API_KEY || undefined,
    searchMaxScrape: positiveInt(env, 'ICECRAWL_SEARCH_MAX_SCRAPE', 20),
    maxUploadBytes: positiveInt(env, 'ICECRAWL_MAX_UPLOAD_BYTES', 50 * 1024 * 1024),
    interactCode: env.ICECRAWL_INTERACT_CODE === 'true',
    interactMaxSessions: positiveInt(env, 'ICECRAWL_INTERACT_MAX_SESSIONS', 5),
    monitorMinIntervalMinutes: positiveInt(env, 'ICECRAWL_MONITOR_MIN_INTERVAL_MINUTES', 15),
    monitorMaxPages: positiveInt(env, 'ICECRAWL_MONITOR_MAX_PAGES', 50),
    providersFile: env.ICECRAWL_PROVIDERS_FILE || undefined,
    dashboard: env.ICECRAWL_DASHBOARD !== 'false',
    adminToken: loadAdminToken(env),
    adminOpen: env.ICECRAWL_ADMIN_OPEN === 'true',
    proxiesEnhanced: parseProxyList(env.ICECRAWL_PROXIES_ENHANCED, 'ICECRAWL_PROXIES_ENHANCED', env.ICECRAWL_ALLOW_PRIVATE_NETWORKS === 'true'),
    proxiesStealth: parseProxyList(env.ICECRAWL_PROXIES_STEALTH, 'ICECRAWL_PROXIES_STEALTH', env.ICECRAWL_ALLOW_PRIVATE_NETWORKS === 'true'),
    proxyDomainIntervalMs: nonNegativeInt(env, 'ICECRAWL_PROXY_DOMAIN_INTERVAL_MS', 1000),
    extractMaxPages: positiveInt(env, 'ICECRAWL_EXTRACT_MAX_PAGES', 20),
    rateLimitPerMinute: nonNegativeInt(env, 'ICECRAWL_RATE_LIMIT_PER_MINUTE', 0),
    jobMaxRuntimeHours: positiveInt(env, 'ICECRAWL_JOB_MAX_RUNTIME_HOURS', 6),
    logLevel: loadLogLevel(env),
  };
}
