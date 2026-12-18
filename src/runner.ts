import { evaluateDiff, isMutatingMethod } from './diff.js';
import type {
  AuthCredentials,
  DiffResult,
  HttpResponseSnapshot,
  ReplayRequest,
  RunnerOptions,
} from './types.js';

const STRIP_ALWAYS = new Set([
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'accept-encoding',
  'authorization',
  'cookie',
]);

function buildHeaders(
  baseHeaders: Record<string, string>,
  auth: AuthCredentials | undefined,
  extraStripNames: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseHeaders)) {
    const lower = k.toLowerCase();
    if (lower.startsWith(':') || STRIP_ALWAYS.has(lower) || extraStripNames.has(lower)) {
      continue;
    }
    out[k] = v;
  }
  if (auth) {
    for (const [k, v] of Object.entries(auth.headers)) {
      out[k] = v;
    }
  }
  return out;
}

async function sendRequest(
  req: ReplayRequest,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<HttpResponseSnapshot> {
  const start = performance.now();
  const method = req.method.toUpperCase();
  const allowBody = method !== 'GET' && method !== 'HEAD';
  try {
    const res = await fetch(req.url, {
      method,
      headers,
      body: allowBody && req.body !== undefined ? req.body : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.text();
    const resHeaders: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      resHeaders[key] = value;
    });
    return {
      status: res.status,
      headers: resHeaders,
      body,
      bytes: Buffer.byteLength(body, 'utf8'),
      durationMs: Math.round(performance.now() - start),
    };
  } catch (err) {
    return {
      status: 0,
      headers: {},
      body: '',
      bytes: 0,
      durationMs: Math.round(performance.now() - start),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildReproCurl(
  req: ReplayRequest,
  headers: Record<string, string>,
  authHeaderNames: ReadonlySet<string>,
  label: string,
  showTokens: boolean,
): string {
  const parts: string[] = ['curl', '-i', '-X', req.method.toUpperCase(), shellQuote(req.url)];
  for (const [k, v] of Object.entries(headers)) {
    const isAuth = authHeaderNames.has(k.toLowerCase()) || k.toLowerCase() === 'authorization' || k.toLowerCase() === 'cookie';
    const displayVal = isAuth && !showTokens ? `<REDACTED_${label}>` : v;
    parts.push('-H', shellQuote(`${k}: ${displayVal}`));
  }
  const method = req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && req.body !== undefined) {
    parts.push('--data-raw', shellQuote(req.body));
  }
  return parts.join(' ');
}

export async function runReplay(
  requests: readonly ReplayRequest[],
  options: RunnerOptions = {},
): Promise<DiffResult[]> {
  const probeUnauth = options.probeUnauth ?? true;
  const allowMutations = options.allowMutations ?? false;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const showTokens = options.showTokens ?? false;

  const customAuthNames = new Set<string>();
  for (const creds of [options.authA, options.authB]) {
    if (!creds) continue;
    for (const k of Object.keys(creds.headers)) {
      customAuthNames.add(k.toLowerCase());
    }
  }

  const results: DiffResult[] = new Array<DiffResult>(requests.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = cursor++;
      if (idx >= requests.length) return;
      const req = requests[idx];
      if (!req) return;

      if (isMutatingMethod(req.method) && !allowMutations) {
        results[idx] = {
          name: req.name,
          method: req.method.toUpperCase(),
          url: req.url,
          verdict: 'SKIP',
          reason: 'Mutating method skipped (pass --allow-mutations to replay)',
          statusA: null,
          statusB: null,
          statusUnauth: null,
          bytesA: null,
          bytesB: null,
          bytesUnauth: null,
          schemaSimilarity: null,
          valueOverlap: null,
          leakedFields: [],
          reproCurl: null,
        };
        continue;
      }

      const headersA = buildHeaders(req.headers, options.authA, customAuthNames);
      const headersB = buildHeaders(req.headers, options.authB, customAuthNames);
      const headersUnauth = buildHeaders(req.headers, undefined, customAuthNames);

      const respA = await sendRequest(req, headersA, timeoutMs);
      const respB = await sendRequest(req, headersB, timeoutMs);
      const respUnauth = probeUnauth ? await sendRequest(req, headersUnauth, timeoutMs) : null;

      const evaluated = evaluateDiff(req, respA, respB, respUnauth, {
        ignoreFields: options.ignoreFields,
      });

      let reproCurl: string | null = null;
      if (evaluated.verdict === 'BYPASS' || evaluated.verdict === 'REVIEW') {
        const isUnauthBypass = evaluated.reason.toLowerCase().startsWith('unauthenticated');
        reproCurl = buildReproCurl(
          req,
          isUnauthBypass ? headersUnauth : headersB,
          customAuthNames,
          isUnauthBypass ? 'UNAUTH' : 'USER_B',
          showTokens,
        );
      }

      results[idx] = { ...evaluated, reproCurl };
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, requests.length)) }, () => worker());
  await Promise.all(workers);
  return results;
}
