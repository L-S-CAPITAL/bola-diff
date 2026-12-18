import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { comparePayloads, evaluateDiff } from '../src/diff.js';
import type { HttpResponseSnapshot, ReplayRequest } from '../src/types.js';

function snap(status: number, body: unknown, error?: string): HttpResponseSnapshot {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: text,
    bytes: Buffer.byteLength(text, 'utf8'),
    durationMs: 5,
    error,
  };
}

function req(overrides: Partial<ReplayRequest> = {}): ReplayRequest {
  return {
    name: 'Test endpoint',
    method: 'GET',
    url: 'http://127.0.0.1:3000/api/invoices/1001',
    headers: {},
    expectedAuth: true,
    ...overrides,
  };
}

describe('comparePayloads', () => {
  it('ignores default volatile fields like timestamp and request_id', () => {
    const a = JSON.stringify({ status: 'ok', timestamp: '2026-01-01T00:00:00Z', request_id: 'aaa' });
    const b = JSON.stringify({ status: 'ok', timestamp: '2026-12-18T00:00:00Z', request_id: 'bbb' });
    const cmp = comparePayloads(a, b);
    assert.equal(cmp.valueOverlap, 1);
    assert.equal(cmp.schemaSimilarity, 1);
    assert.deepEqual(cmp.leakedFields, []);
  });

  it('does not treat shared non-privileged role "member" as a sensitive leak', () => {
    const a = JSON.stringify({ user_id: 1, email: 'alice@test.io', role: 'member', plan: 'pro' });
    const b = JSON.stringify({ user_id: 2, email: 'bob@test.io', role: 'member', plan: 'free' });
    const cmp = comparePayloads(a, b);
    assert.deepEqual(cmp.leakedFields, []);
    assert.equal(cmp.schemaSimilarity, 1);
    assert.ok(cmp.valueOverlap <= 0.35);
  });

  it('detects leaked sensitive fields inside arrays even when reordered', () => {
    const a = JSON.stringify({ users: [{ email: 'alice@test.io', role: 'admin' }] });
    const b = JSON.stringify({
      users: [
        { email: 'bob@test.io', role: 'member' },
        { email: 'alice@test.io', role: 'admin' },
      ],
    });
    const cmp = comparePayloads(a, b);
    assert.ok(cmp.leakedFields.includes('users[].email'));
    assert.ok(cmp.leakedFields.includes('users[].role'));
  });
});

describe('evaluateDiff', () => {
  it('marks identical sensitive response for User B as BYPASS', () => {
    const res = evaluateDiff(
      req(),
      snap(200, { invoice_id: 1001, email: 'alice@test.io', amount: 4200 }),
      snap(200, { invoice_id: 1001, email: 'alice@test.io', amount: 4200 }),
      snap(401, { error: 'unauthorized' }),
    );
    assert.equal(res.verdict, 'BYPASS');
    assert.ok(res.leakedFields.includes('email'));
    assert.ok(res.leakedFields.includes('amount'));
  });

  it('marks same-schema distinct-value 200 responses as SCOPED (no false positive on /api/me)', () => {
    const res = evaluateDiff(
      req({ url: 'http://127.0.0.1:3000/api/me' }),
      snap(200, { user_id: 1, email: 'alice@test.io', plan: 'enterprise' }),
      snap(200, { user_id: 2, email: 'bob@test.io', plan: 'starter' }),
      snap(401, { error: 'unauthorized' }),
    );
    assert.equal(res.verdict, 'SCOPED');
    assert.deepEqual(res.leakedFields, []);
  });

  it('marks 403/404 for User B as BLOCKED', () => {
    const res403 = evaluateDiff(req(), snap(200, { id: 1 }), snap(403, { error: 'forbidden' }), snap(401, {}));
    const res404 = evaluateDiff(req(), snap(200, { id: 1 }), snap(404, { error: 'not found' }), snap(401, {}));
    assert.equal(res403.verdict, 'BLOCKED');
    assert.equal(res404.verdict, 'BLOCKED');
  });

  it('marks identical non-sensitive unauthenticated 200 as PUBLIC when expectedAuth is not set', () => {
    const res = evaluateDiff(
      req({ expectedAuth: undefined, url: 'http://127.0.0.1:3000/api/health' }),
      snap(200, { status: 'ok', service: 'demo' }),
      snap(200, { status: 'ok', service: 'demo' }),
      snap(200, { status: 'ok', service: 'demo' }),
    );
    assert.equal(res.verdict, 'PUBLIC');
  });

  it('marks unauthenticated 200 with sensitive fields as BYPASS even without expectedAuth', () => {
    const res = evaluateDiff(
      req({ expectedAuth: undefined }),
      snap(200, { email: 'alice@test.io', api_key: 'sk_live_12345' }),
      snap(200, { email: 'alice@test.io', api_key: 'sk_live_12345' }),
      snap(200, { email: 'alice@test.io', api_key: 'sk_live_12345' }),
    );
    assert.equal(res.verdict, 'BYPASS');
    assert.match(res.reason, /Unauthenticated/i);
  });

  it('marks non-2xx baseline (User A) as SKIP', () => {
    const res = evaluateDiff(req(), snap(401, { error: 'expired' }), snap(401, {}), snap(401, {}));
    assert.equal(res.verdict, 'SKIP');
  });

  it('marks 5xx for User B as REVIEW', () => {
    const res = evaluateDiff(req(), snap(200, { id: 1 }), snap(500, { error: 'boom' }), snap(401, {}));
    assert.equal(res.verdict, 'REVIEW');
  });
});
