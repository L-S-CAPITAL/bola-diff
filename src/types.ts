export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export interface ReplayRequest {
  name: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  expectedAuth?: boolean;
}

export interface HttpResponseSnapshot {
  status: number;
  headers: Record<string, string>;
  body: string;
  bytes: number;
  durationMs: number;
  error?: string;
}

export type Verdict = 'BYPASS' | 'REVIEW' | 'SCOPED' | 'BLOCKED' | 'PUBLIC' | 'SKIP';

export interface DiffResult {
  name: string;
  method: string;
  url: string;
  verdict: Verdict;
  reason: string;
  statusA: number | null;
  statusB: number | null;
  statusUnauth: number | null;
  bytesA: number | null;
  bytesB: number | null;
  bytesUnauth: number | null;
  schemaSimilarity: number | null;
  valueOverlap: number | null;
  leakedFields: string[];
  reproCurl: string | null;
}

export interface RunSummary {
  total: number;
  bypass: number;
  review: number;
  scoped: number;
  blocked: number;
  public: number;
  skip: number;
}

export interface RunReport {
  tool: 'bola-diff';
  version: string;
  timestamp: string;
  demo: boolean;
  allowMutations: boolean;
  summary: RunSummary;
  results: DiffResult[];
}

export interface AuthCredentials {
  headers: Record<string, string>;
}

export interface DiffOptions {
  ignoreFields?: ReadonlySet<string>;
}

export interface RunnerOptions {
  authA?: AuthCredentials;
  authB?: AuthCredentials;
  probeUnauth?: boolean;
  allowMutations?: boolean;
  timeoutMs?: number;
  concurrency?: number;
  ignoreFields?: ReadonlySet<string>;
  showTokens?: boolean;
}

export interface LoadOptions {
  baseUrl?: string;
  params?: Record<string, string>;
  includeStatic?: boolean;
}

export type OutputFormat = 'terminal' | 'markdown' | 'json';
