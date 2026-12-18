import type {
  DiffOptions,
  DiffResult,
  HttpResponseSnapshot,
  ReplayRequest,
  RunSummary,
  Verdict,
} from './types.js';

export const DEFAULT_IGNORE_FIELDS: ReadonlySet<string> = new Set([
  'timestamp',
  'ts',
  'time',
  'date',
  'request_id',
  'requestid',
  'trace_id',
  'traceid',
  'correlation_id',
  'correlationid',
  'nonce',
  'etag',
  'uptime',
]);

const SENSITIVE_KEY_RE =
  /email|phone|mobile|ssn|sin|tfn|token|secret|api[_-]?key|password|passwd|card|cvv|iban|bic|address|street|dob|birth|salary|income|balance|amount|total|invoice|owner|user[_-]?id|customer[_-]?id|account[_-]?id|tax|private[_-]?key|credit|bank|passport/i;

const PRIVILEGED_ROLE_VALUES = new Set(['admin', 'superadmin', 'super_admin', 'root', 'owner']);

const TRIVIAL_VALUES = new Set(['', 'null', 'true', 'false', '0', '1', 'none', 'ok', 'n/a', 'undefined']);

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isMutatingMethod(method: string): boolean {
  return !SAFE_METHODS.has(method.toUpperCase());
}

export function isSuccessStatus(status: number | null): boolean {
  return status !== null && status >= 200 && status < 300;
}

export function isBlockedStatus(status: number | null): boolean {
  return status === 401 || status === 403 || status === 404;
}

interface LeafEntry {
  schemaPath: string;
  fieldName: string;
  value: string;
}

function tryParseJson(body: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = body.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

function flattenJson(value: unknown, schemaPath: string, fieldName: string, out: LeafEntry[]): void {
  if (value === null || value === undefined) {
    out.push({ schemaPath, fieldName, value: 'null' });
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out.push({ schemaPath: `${schemaPath}[]`, fieldName, value: '[]' });
      return;
    }
    for (const item of value) {
      flattenJson(item, `${schemaPath}[]`, fieldName, out);
    }
    return;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) {
      out.push({ schemaPath, fieldName, value: '{}' });
      return;
    }
    for (const [k, v] of entries) {
      const nextPath = schemaPath ? `${schemaPath}.${k}` : k;
      flattenJson(v, nextPath, k, out);
    }
    return;
  }
  out.push({ schemaPath, fieldName, value: String(value) });
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 1 : intersection / union;
}

function isSensitiveLeaf(entry: LeafEntry): boolean {
  const normalizedVal = entry.value.trim().toLowerCase();
  if (normalizedVal.length <= 1 || TRIVIAL_VALUES.has(normalizedVal)) {
    return false;
  }
  if (SENSITIVE_KEY_RE.test(entry.fieldName)) {
    return true;
  }
  if (/^role$/i.test(entry.fieldName) && PRIVILEGED_ROLE_VALUES.has(normalizedVal)) {
    return true;
  }
  return false;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface PayloadComparison {
  schemaSimilarity: number;
  valueOverlap: number;
  leakedFields: string[];
}

export function comparePayloads(
  bodyA: string,
  bodyB: string,
  ignoreFields: ReadonlySet<string> = DEFAULT_IGNORE_FIELDS,
): PayloadComparison {
  const jsonA = tryParseJson(bodyA);
  const jsonB = tryParseJson(bodyB);

  if (jsonA.ok && jsonB.ok) {
    const leavesA: LeafEntry[] = [];
    const leavesB: LeafEntry[] = [];
    flattenJson(jsonA.value, '', '', leavesA);
    flattenJson(jsonB.value, '', '', leavesB);

    const schemaA = new Set<string>();
    const schemaB = new Set<string>();
    const pairsA = new Set<string>();
    const pairsB = new Set<string>();

    for (const leaf of leavesA) {
      schemaA.add(leaf.schemaPath);
      if (!ignoreFields.has(leaf.fieldName.toLowerCase())) {
        pairsA.add(`${leaf.schemaPath}=${leaf.value}`);
      }
    }
    for (const leaf of leavesB) {
      schemaB.add(leaf.schemaPath);
      if (!ignoreFields.has(leaf.fieldName.toLowerCase())) {
        pairsB.add(`${leaf.schemaPath}=${leaf.value}`);
      }
    }

    const leaked = new Set<string>();
    for (const leaf of leavesA) {
      if (ignoreFields.has(leaf.fieldName.toLowerCase())) continue;
      if (!isSensitiveLeaf(leaf)) continue;
      if (pairsB.has(`${leaf.schemaPath}=${leaf.value}`)) {
        leaked.add(leaf.schemaPath || leaf.fieldName);
      }
    }

    // Also measure recall of A's pairs inside B so subset leaks (e.g. partial object) still show up
    let overlap = jaccard(pairsA, pairsB);
    if (pairsA.size > 0) {
      let inBoth = 0;
      for (const p of pairsA) {
        if (pairsB.has(p)) inBoth++;
      }
      overlap = Math.max(overlap, inBoth / pairsA.size);
    }

    return {
      schemaSimilarity: round2(jaccard(schemaA, schemaB)),
      valueOverlap: round2(overlap),
      leakedFields: [...leaked].sort(),
    };
  }

  // Plain-text / HTML fallback
  const trimmedA = bodyA.trim();
  const trimmedB = bodyB.trim();
  if (trimmedA === trimmedB) {
    return { schemaSimilarity: 1, valueOverlap: 1, leakedFields: [] };
  }
  const linesA = new Set(
    trimmedA
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean),
  );
  const linesB = new Set(
    trimmedB
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean),
  );
  const sim = round2(jaccard(linesA, linesB));
  return { schemaSimilarity: sim, valueOverlap: sim, leakedFields: [] };
}

export function evaluateDiff(
  request: ReplayRequest,
  respA: HttpResponseSnapshot,
  respB: HttpResponseSnapshot,
  respUnauth: HttpResponseSnapshot | null,
  options: DiffOptions = {},
): Omit<DiffResult, 'reproCurl'> {
  const ignoreFields = options.ignoreFields ?? DEFAULT_IGNORE_FIELDS;
  const base = {
    name: request.name,
    method: request.method.toUpperCase(),
    url: request.url,
    statusA: respA.error ? null : respA.status,
    statusB: respB.error ? null : respB.status,
    statusUnauth: respUnauth ? (respUnauth.error ? null : respUnauth.status) : null,
    bytesA: respA.error ? null : respA.bytes,
    bytesB: respB.error ? null : respB.bytes,
    bytesUnauth: respUnauth ? (respUnauth.error ? null : respUnauth.bytes) : null,
  };

  if (respA.error) {
    return {
      ...base,
      verdict: 'SKIP',
      reason: `Baseline (User A) request failed: ${respA.error}`,
      schemaSimilarity: null,
      valueOverlap: null,
      leakedFields: [],
    };
  }

  if (!isSuccessStatus(respA.status)) {
    return {
      ...base,
      verdict: 'SKIP',
      reason: `Baseline (User A) returned non-2xx (${respA.status}); cannot confirm bypass`,
      schemaSimilarity: null,
      valueOverlap: null,
      leakedFields: [],
    };
  }

  if (respB.error) {
    return {
      ...base,
      verdict: 'REVIEW',
      reason: `Secondary (User B) request failed: ${respB.error}`,
      schemaSimilarity: null,
      valueOverlap: null,
      leakedFields: [],
    };
  }

  // Check unauthenticated exposure first when probed
  if (respUnauth && !respUnauth.error && isSuccessStatus(respUnauth.status)) {
    const cmpU = comparePayloads(respA.body, respUnauth.body, ignoreFields);
    const matchesA = cmpU.valueOverlap >= 0.7 || cmpU.leakedFields.length > 0;
    if (matchesA) {
      if (request.expectedAuth || cmpU.leakedFields.length > 0) {
        return {
          ...base,
          verdict: 'BYPASS',
          reason:
            cmpU.leakedFields.length > 0
              ? `Unauthenticated caller received 2xx with User A sensitive fields (${cmpU.leakedFields.join(', ')})`
              : `Unauthenticated caller matched expected-auth endpoint (${Math.round(cmpU.valueOverlap * 100)}% overlap)`,
          schemaSimilarity: cmpU.schemaSimilarity,
          valueOverlap: cmpU.valueOverlap,
          leakedFields: cmpU.leakedFields,
        };
      }
      return {
        ...base,
        verdict: 'PUBLIC',
        reason: 'Identical non-sensitive 2xx response without authentication',
        schemaSimilarity: cmpU.schemaSimilarity,
        valueOverlap: cmpU.valueOverlap,
        leakedFields: [],
      };
    }
  }

  if (isBlockedStatus(respB.status)) {
    const note = respB.status === 404 ? ' (404 not found / hidden)' : '';
    return {
      ...base,
      verdict: 'BLOCKED',
      reason: `User B rejected with HTTP ${respB.status}${note}`,
      schemaSimilarity: null,
      valueOverlap: null,
      leakedFields: [],
    };
  }

  if (respB.status >= 500) {
    return {
      ...base,
      verdict: 'REVIEW',
      reason: `User B triggered HTTP ${respB.status}; inspect error handling`,
      schemaSimilarity: null,
      valueOverlap: null,
      leakedFields: [],
    };
  }

  if (!isSuccessStatus(respB.status)) {
    return {
      ...base,
      verdict: 'BLOCKED',
      reason: `User B returned HTTP ${respB.status}`,
      schemaSimilarity: null,
      valueOverlap: null,
      leakedFields: [],
    };
  }

  // Both A and B returned 2xx — run semantic diff
  const cmp = comparePayloads(respA.body, respB.body, ignoreFields);

  if (cmp.leakedFields.length > 0 || cmp.valueOverlap >= 0.7) {
    const parts: string[] = [];
    if (cmp.valueOverlap >= 0.7) {
      parts.push(`${Math.round(cmp.valueOverlap * 100)}% value overlap`);
    }
    if (cmp.leakedFields.length > 0) {
      parts.push(`leaked ${cmp.leakedFields.join(', ')}`);
    }
    return {
      ...base,
      verdict: 'BYPASS',
      reason: `User B received ${respB.status} matching User A (${parts.join('; ')})`,
      schemaSimilarity: cmp.schemaSimilarity,
      valueOverlap: cmp.valueOverlap,
      leakedFields: cmp.leakedFields,
    };
  }

  if (cmp.schemaSimilarity >= 0.7 && cmp.valueOverlap <= 0.35) {
    return {
      ...base,
      verdict: 'SCOPED',
      reason: `Both 2xx with matching schema (${Math.round(cmp.schemaSimilarity * 100)}%) but distinct values (${Math.round(cmp.valueOverlap * 100)}% overlap) — likely self-scoped`,
      schemaSimilarity: cmp.schemaSimilarity,
      valueOverlap: cmp.valueOverlap,
      leakedFields: [],
    };
  }

  return {
    ...base,
    verdict: 'REVIEW',
    reason: `User B returned ${respB.status} with partial overlap (${Math.round(cmp.valueOverlap * 100)}% values, ${Math.round(cmp.schemaSimilarity * 100)}% schema)`,
    schemaSimilarity: cmp.schemaSimilarity,
    valueOverlap: cmp.valueOverlap,
    leakedFields: cmp.leakedFields,
  };
}

export function summarizeResults(results: readonly DiffResult[]): RunSummary {
  const counts: Record<Verdict, number> = {
    BYPASS: 0,
    REVIEW: 0,
    SCOPED: 0,
    BLOCKED: 0,
    PUBLIC: 0,
    SKIP: 0,
  };
  for (const r of results) {
    counts[r.verdict]++;
  }
  return {
    total: results.length,
    bypass: counts.BYPASS,
    review: counts.REVIEW,
    scoped: counts.SCOPED,
    blocked: counts.BLOCKED,
    public: counts.PUBLIC,
    skip: counts.SKIP,
  };
}
