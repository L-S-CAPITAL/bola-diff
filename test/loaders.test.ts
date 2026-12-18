import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseRequestsContent } from '../src/loaders.js';

describe('parseRequestsContent', () => {
  it('loads a YAML route list and resolves baseUrl + JSON object bodies', () => {
    const yaml = `
baseUrl: http://localhost:4000/
headers:
  X-Client: test
requests:
  - name: Get invoice
    method: get
    url: /api/invoices/42
    expectedAuth: true
  - path: /api/items
    method: POST
    body:
      name: widget
`;
    const list = parseRequestsContent(yaml, 'routes.yaml');
    assert.equal(list.length, 2);
    assert.equal(list[0]?.url, 'http://localhost:4000/api/invoices/42');
    assert.equal(list[0]?.method, 'GET');
    assert.equal(list[0]?.headers['X-Client'], 'test');
    assert.equal(list[0]?.expectedAuth, true);
    assert.equal(list[1]?.headers['Content-Type'], 'application/json');
    assert.equal(list[1]?.body, '{"name":"widget"}');
  });

  it('loads HAR 1.2, skips static assets and pseudo-headers, and deduplicates', () => {
    const har = JSON.stringify({
      log: {
        version: '1.2',
        entries: [
          {
            request: {
              method: 'GET',
              url: 'https://app.test/static/app.js',
              headers: [],
            },
          },
          {
            request: {
              method: 'GET',
              url: 'https://app.test/api/orders/7?expand=true',
              headers: [
                { name: ':authority', value: 'app.test' },
                { name: 'Accept', value: 'application/json' },
              ],
            },
          },
          {
            request: {
              method: 'GET',
              url: 'https://app.test/api/orders/7?expand=true',
              headers: [{ name: 'Accept', value: 'application/json' }],
            },
          },
        ],
      },
    });
    const list = parseRequestsContent(har, 'capture.har');
    assert.equal(list.length, 1);
    assert.equal(list[0]?.url, 'https://app.test/api/orders/7?expand=true');
    assert.equal(list[0]?.headers[':authority'], undefined);
    assert.equal(list[0]?.headers['Accept'], 'application/json');

    const withStatic = parseRequestsContent(har, 'capture.har', { includeStatic: true });
    assert.equal(withStatic.length, 2);
  });

  it('loads OpenAPI 3.0 YAML with path param defaults and overrides', () => {
    const spec = `
openapi: "3.0.3"
servers:
  - url: https://api.example.test
security:
  - bearerAuth: []
paths:
  /invoices/{id}:
    get:
      summary: Fetch invoice
      parameters:
        - name: id
          in: path
          schema:
            type: integer
            example: 99
  /health:
    get:
      security: []
`;
    const list = parseRequestsContent(spec, 'openapi.yaml', { params: { id: '1001' } });
    assert.equal(list.length, 2);
    assert.equal(list[0]?.url, 'https://api.example.test/invoices/1001');
    assert.equal(list[0]?.name, 'Fetch invoice');
    assert.equal(list[0]?.expectedAuth, true);
    assert.equal(list[1]?.url, 'https://api.example.test/health');
    assert.equal(list[1]?.expectedAuth, false);
  });
});
