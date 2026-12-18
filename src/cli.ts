#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { startDemoServer } from './demo.js';
import { DEFAULT_IGNORE_FIELDS, summarizeResults } from './diff.js';
import { formatReport } from './format.js';
import { loadRequests } from './loaders.js';
import { runReplay } from './runner.js';
import type { AuthCredentials, OutputFormat, RunReport } from './types.js';

const VERSION = '0.1.0';

const HELP = `bola-diff v${VERSION} — Deterministic BOLA/IDOR & BFLA replay CLI

Usage:
  bola-diff --demo [--format terminal|markdown|json] [--no-fail]
  bola-diff -i <file> --token-a <tok> --token-b <tok> [options]

Options:
  -i, --input <file>          HAR 1.2, OpenAPI 3.x/2.0, or YAML/JSON route list
      --demo                  Run against the built-in local vulnerable API (127.0.0.1)
      --base-url <url>        Base URL for relative paths or OpenAPI servers
      --token-a <tok>         Bearer token for User A (or env BOLA_TOKEN_A)
      --token-b <tok>         Bearer token for User B (or env BOLA_TOKEN_B)
      --cookie-a <val>        Cookie header value for User A
      --cookie-b <val>        Cookie header value for User B
      --auth-a <Header: val>  Custom auth header for User A (or env BOLA_AUTH_A)
      --auth-b <Header: val>  Custom auth header for User B (or env BOLA_AUTH_B)
      --param <key=val>       Substitute OpenAPI path parameter (repeatable)
      --ignore-field <name>   Ignore volatile JSON leaf field (repeatable)
      --allow-mutations       Replay POST/PUT/PATCH/DELETE (skipped by default)
      --include-static        Include static assets when loading HAR files
      --no-unauth             Skip unauthenticated probe
      --timeout <ms>          Per-request timeout in ms (default: 10000)
      --concurrency <n>       Concurrent requests (default: 4)
      --format <fmt>          terminal (default), markdown, or json
      --show-tokens           Print raw auth tokens in curl reproducers (redacted by default)
      --no-fail               Exit 0 even when bypasses are confirmed
  -h, --help                  Show this help message
  -v, --version               Show version

Exit codes:
  0  No confirmed bypasses (or --no-fail)
  1  Error (invalid arguments, parse failure, runtime error)
  2  One or more confirmed BYPASS findings
`;

function parseHeaderString(raw: string): [string, string] {
  const idx = raw.indexOf(':');
  if (idx <= 0) {
    throw new Error(`Invalid header "${raw}". Expected "Header-Name: value".`);
  }
  return [raw.slice(0, idx).trim(), raw.slice(idx + 1).trim()];
}

function buildCredentials(opts: {
  token?: string;
  cookie?: string;
  auth?: string[];
  envToken?: string;
  envAuth?: string;
}): AuthCredentials | undefined {
  const headers: Record<string, string> = {};
  const token = opts.token ?? opts.envToken;
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (opts.cookie) headers['Cookie'] = opts.cookie;
  const authList = [...(opts.envAuth ? [opts.envAuth] : []), ...(opts.auth ?? [])];
  for (const raw of authList) {
    const [k, v] = parseHeaderString(raw);
    headers[k] = v;
  }
  return Object.keys(headers).length > 0 ? { headers } : undefined;
}

function parseKeyValues(items: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of items ?? []) {
    const idx = item.indexOf('=');
    if (idx <= 0) {
      throw new Error(`Invalid --param "${item}". Expected "key=value".`);
    }
    out[item.slice(0, idx).trim()] = item.slice(idx + 1);
  }
  return out;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      input: { type: 'string', short: 'i' },
      demo: { type: 'boolean', default: false },
      'base-url': { type: 'string' },
      'token-a': { type: 'string' },
      'token-b': { type: 'string' },
      'cookie-a': { type: 'string' },
      'cookie-b': { type: 'string' },
      'auth-a': { type: 'string', multiple: true },
      'auth-b': { type: 'string', multiple: true },
      param: { type: 'string', multiple: true },
      'ignore-field': { type: 'string', multiple: true },
      'allow-mutations': { type: 'boolean', default: false },
      'include-static': { type: 'boolean', default: false },
      'no-unauth': { type: 'boolean', default: false },
      timeout: { type: 'string', default: '10000' },
      concurrency: { type: 'string', default: '4' },
      format: { type: 'string', default: 'terminal' },
      'show-tokens': { type: 'boolean', default: false },
      'no-fail': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const format = values.format as OutputFormat;
  if (format !== 'terminal' && format !== 'markdown' && format !== 'json') {
    throw new Error(`Invalid --format "${values.format}". Expected terminal, markdown, or json.`);
  }

  const timeoutMs = Number(values.timeout);
  const concurrency = Number(values.concurrency);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid --timeout "${values.timeout}".`);
  }
  if (!Number.isFinite(concurrency) || concurrency < 1) {
    throw new Error(`Invalid --concurrency "${values.concurrency}".`);
  }

  const ignoreFields = new Set(DEFAULT_IGNORE_FIELDS);
  for (const f of values['ignore-field'] ?? []) {
    ignoreFields.add(f.trim().toLowerCase());
  }

  if (values.demo) {
    const demo = await startDemoServer();
    try {
      const results = await runReplay(demo.requests, {
        authA: demo.authA,
        authB: demo.authB,
        probeUnauth: !values['no-unauth'],
        allowMutations: true,
        timeoutMs,
        concurrency,
        ignoreFields,
        showTokens: values['show-tokens'],
      });
      const report: RunReport = {
        tool: 'bola-diff',
        version: VERSION,
        timestamp: new Date().toISOString(),
        demo: true,
        allowMutations: true,
        summary: summarizeResults(results),
        results,
      };
      process.stdout.write(`${formatReport(report, format)}\n`);
      if (report.summary.bypass > 0 && !values['no-fail']) {
        process.exitCode = 2;
      }
    } finally {
      await demo.close();
    }
    return;
  }

  if (!values.input) {
    process.stderr.write('Error: provide -i <file> or run with --demo. Use --help for usage.\n');
    process.exitCode = 1;
    return;
  }

  const authA = buildCredentials({
    token: values['token-a'],
    cookie: values['cookie-a'],
    auth: values['auth-a'],
    envToken: process.env['BOLA_TOKEN_A'],
    envAuth: process.env['BOLA_AUTH_A'],
  });
  const authB = buildCredentials({
    token: values['token-b'],
    cookie: values['cookie-b'],
    auth: values['auth-b'],
    envToken: process.env['BOLA_TOKEN_B'],
    envAuth: process.env['BOLA_AUTH_B'],
  });

  if (!authA || !authB) {
    throw new Error(
      'Both User A and User B credentials are required (use --token-a/--token-b, --cookie-a/--cookie-b, --auth-a/--auth-b, or BOLA_TOKEN_A/BOLA_TOKEN_B).',
    );
  }

  const params = parseKeyValues(values.param);
  const requests = await loadRequests(values.input, {
    baseUrl: values['base-url'],
    params,
    includeStatic: values['include-static'],
  });

  if (requests.length === 0) {
    throw new Error(`No replayable HTTP requests found in "${values.input}".`);
  }

  const results = await runReplay(requests, {
    authA,
    authB,
    probeUnauth: !values['no-unauth'],
    allowMutations: values['allow-mutations'],
    timeoutMs,
    concurrency,
    ignoreFields,
    showTokens: values['show-tokens'],
  });

  const report: RunReport = {
    tool: 'bola-diff',
    version: VERSION,
    timestamp: new Date().toISOString(),
    demo: false,
    allowMutations: Boolean(values['allow-mutations']),
    summary: summarizeResults(results),
    results,
  };

  process.stdout.write(`${formatReport(report, format)}\n`);
  if (report.summary.bypass > 0 && !values['no-fail']) {
    process.exitCode = 2;
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${msg}\n`);
  process.exitCode = 1;
});
