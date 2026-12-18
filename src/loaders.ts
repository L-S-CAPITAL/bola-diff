import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { LoadOptions, ReplayRequest } from './types.js';

const STATIC_EXT_RE =
  /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|mp4|webm|mp3|wav|pdf)(?:[?#]|$)/i;

const OPENAPI_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function resolveUrl(rawUrl: string, baseUrl?: string): string {
  if (/^https?:\/\//i.test(rawUrl)) return rawUrl;
  if (!baseUrl) {
    throw new Error(`Relative URL "${rawUrl}" requires --base-url or a baseUrl field in the input file.`);
  }
  const cleanBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  const cleanPath = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
  return `${cleanBase}${cleanPath}`;
}

function toStringRecord(v: unknown): Record<string, string> {
  if (!isRecord(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (val !== undefined && val !== null) {
      out[k] = String(val);
    }
  }
  return out;
}

function loadHar(doc: Record<string, unknown>, options: LoadOptions): ReplayRequest[] {
  const log = doc['log'];
  if (!isRecord(log) || !Array.isArray(log['entries'])) {
    throw new Error('Invalid HAR file: missing log.entries array.');
  }
  const out: ReplayRequest[] = [];
  const seen = new Set<string>();

  for (const entry of log['entries']) {
    if (!isRecord(entry) || !isRecord(entry['request'])) continue;
    const req = entry['request'];
    const method = typeof req['method'] === 'string' ? req['method'].toUpperCase() : 'GET';
    const rawUrl = typeof req['url'] === 'string' ? req['url'] : '';
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) continue;
    if (!options.includeStatic && STATIC_EXT_RE.test(rawUrl)) continue;

    let finalUrl = rawUrl;
    if (options.baseUrl) {
      const parsed = new URL(rawUrl);
      finalUrl = resolveUrl(`${parsed.pathname}${parsed.search}`, options.baseUrl);
    }

    const headers: Record<string, string> = {};
    if (Array.isArray(req['headers'])) {
      for (const h of req['headers']) {
        if (!isRecord(h)) continue;
        const name = typeof h['name'] === 'string' ? h['name'] : '';
        const value = typeof h['value'] === 'string' ? h['value'] : '';
        if (!name || name.startsWith(':')) continue;
        headers[name] = value;
      }
    }

    let body: string | undefined;
    if (isRecord(req['postData']) && typeof req['postData']['text'] === 'string') {
      body = req['postData']['text'];
    }

    const dedupeKey = `${method} ${finalUrl} ${body ?? ''}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const parsed = new URL(finalUrl);
    out.push({
      name: `${method} ${parsed.pathname}`,
      method,
      url: finalUrl,
      headers,
      body,
    });
  }

  return out;
}

function loadOpenApi(doc: Record<string, unknown>, options: LoadOptions): ReplayRequest[] {
  const paths = doc['paths'];
  if (!isRecord(paths)) {
    throw new Error('Invalid OpenAPI document: missing paths object.');
  }

  let baseUrl = options.baseUrl;
  if (!baseUrl && Array.isArray(doc['servers'])) {
    const first = doc['servers'][0];
    if (isRecord(first) && typeof first['url'] === 'string') {
      baseUrl = first['url'];
    }
  }
  if (!baseUrl && typeof doc['host'] === 'string') {
    const schemes = Array.isArray(doc['schemes']) ? doc['schemes'] : ['https'];
    const scheme = typeof schemes[0] === 'string' ? schemes[0] : 'https';
    const basePath = typeof doc['basePath'] === 'string' ? doc['basePath'] : '';
    baseUrl = `${scheme}://${doc['host']}${basePath}`;
  }

  const userParams = options.params ?? {};
  const out: ReplayRequest[] = [];

  for (const [pathTemplate, pathItem] of Object.entries(paths)) {
    if (!isRecord(pathItem)) continue;
    const pathParams = collectParamDefaults(pathItem['parameters']);

    for (const [methodKey, op] of Object.entries(pathItem)) {
      if (!OPENAPI_METHODS.has(methodKey.toLowerCase()) || !isRecord(op)) continue;
      const method = methodKey.toUpperCase();
      const opParams = { ...pathParams, ...collectParamDefaults(op['parameters']), ...userParams };

      const expandedPath = pathTemplate.replace(/\{([^}]+)\}/g, (_match, rawName: string) => {
        const key = rawName.trim();
        return encodeURIComponent(opParams[key] ?? '1');
      });

      const url = resolveUrl(expandedPath, baseUrl);
      const summary =
        typeof op['summary'] === 'string' && op['summary'].trim()
          ? op['summary'].trim()
          : typeof op['operationId'] === 'string' && op['operationId'].trim()
            ? op['operationId'].trim()
            : `${method} ${expandedPath}`;

      const headers: Record<string, string> = {};
      let body: string | undefined;
      if (isRecord(op['requestBody']) && isRecord(op['requestBody']['content'])) {
        const jsonMedia = op['requestBody']['content']['application/json'];
        if (isRecord(jsonMedia)) {
          headers['Content-Type'] = 'application/json';
          if (jsonMedia['example'] !== undefined) {
            body = JSON.stringify(jsonMedia['example']);
          }
        }
      }

      const expectedAuth =
        (Array.isArray(op['security']) && op['security'].length > 0) ||
        (op['security'] === undefined && Array.isArray(doc['security']) && doc['security'].length > 0);

      out.push({
        name: summary,
        method,
        url,
        headers,
        body,
        expectedAuth,
      });
    }
  }

  return out;
}

function collectParamDefaults(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(raw)) return out;
  for (const p of raw) {
    if (!isRecord(p) || typeof p['name'] !== 'string') continue;
    if (p['example'] !== undefined) {
      out[p['name']] = String(p['example']);
    } else if (isRecord(p['schema'])) {
      if (p['schema']['example'] !== undefined) {
        out[p['name']] = String(p['schema']['example']);
      } else if (p['schema']['default'] !== undefined) {
        out[p['name']] = String(p['schema']['default']);
      }
    }
  }
  return out;
}

function loadRouteList(doc: unknown, options: LoadOptions): ReplayRequest[] {
  let baseUrl = options.baseUrl;
  let sharedHeaders: Record<string, string> = {};
  let items: unknown[];

  if (Array.isArray(doc)) {
    items = doc;
  } else if (isRecord(doc) && Array.isArray(doc['requests'])) {
    if (!baseUrl && typeof doc['baseUrl'] === 'string') {
      baseUrl = doc['baseUrl'];
    }
    sharedHeaders = toStringRecord(doc['headers']);
    items = doc['requests'];
  } else {
    throw new Error('Unsupported route file format. Expected an array or an object with a "requests" array.');
  }

  return items.map((item, idx) => {
    if (!isRecord(item)) {
      throw new Error(`Invalid request entry at index ${idx}: expected an object.`);
    }
    const method = typeof item['method'] === 'string' ? item['method'].toUpperCase() : 'GET';
    const rawUrl = typeof item['url'] === 'string' ? item['url'] : typeof item['path'] === 'string' ? item['path'] : '';
    if (!rawUrl) {
      throw new Error(`Request entry at index ${idx} is missing "url" (or "path").`);
    }
    const url = resolveUrl(rawUrl, baseUrl);
    const name =
      typeof item['name'] === 'string' && item['name'].trim() ? item['name'].trim() : `${method} ${rawUrl}`;
    const headers = { ...sharedHeaders, ...toStringRecord(item['headers']) };
    let body: string | undefined;
    if (typeof item['body'] === 'string') {
      body = item['body'];
    } else if (item['body'] !== undefined && item['body'] !== null) {
      body = JSON.stringify(item['body']);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/json';
      }
    }
    const expectedAuth = typeof item['expectedAuth'] === 'boolean' ? item['expectedAuth'] : undefined;
    return { name, method, url, headers, body, expectedAuth };
  });
}

export function parseRequestsContent(
  content: string,
  filename: string,
  options: LoadOptions = {},
): ReplayRequest[] {
  const ext = extname(filename).toLowerCase();
  const parsed: unknown = ext === '.yaml' || ext === '.yml' ? parseYaml(content) : JSON.parse(content);

  if (isRecord(parsed)) {
    if (isRecord(parsed['log']) && Array.isArray(parsed['log']['entries'])) {
      return loadHar(parsed, options);
    }
    if (typeof parsed['openapi'] === 'string' || typeof parsed['swagger'] === 'string') {
      return loadOpenApi(parsed, options);
    }
  }

  return loadRouteList(parsed, options);
}

export async function loadRequests(filePath: string, options: LoadOptions = {}): Promise<ReplayRequest[]> {
  const content = await readFile(filePath, 'utf-8');
  return parseRequestsContent(content, filePath, options);
}
