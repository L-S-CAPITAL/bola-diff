import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEMO_TOKENS, startDemoServer } from '../src/demo.js';
import { summarizeResults } from '../src/diff.js';
import { runReplay } from '../src/runner.js';

describe('demo server end-to-end replay', () => {
  it('flags 3 bypasses, 1 scoped, 1 blocked, and 1 public when allowMutations=true', async () => {
    const demo = await startDemoServer();
    try {
      const results = await runReplay(demo.requests, {
        authA: demo.authA,
        authB: demo.authB,
        allowMutations: true,
        probeUnauth: true,
      });

      const byPath = new Map(results.map((r) => [new URL(r.url).pathname, r]));
      assert.equal(byPath.get('/api/invoices/1001')?.verdict, 'BYPASS');
      assert.equal(byPath.get('/api/admin/users')?.verdict, 'BYPASS');
      assert.equal(byPath.get('/api/users/1/profile')?.verdict, 'BYPASS');
      assert.equal(byPath.get('/api/me')?.verdict, 'SCOPED');
      assert.equal(byPath.get('/api/invoices/1001/receipt')?.verdict, 'BLOCKED');
      assert.equal(byPath.get('/api/health')?.verdict, 'PUBLIC');

      const summary = summarizeResults(results);
      assert.equal(summary.bypass, 3);
      assert.equal(summary.scoped, 1);
      assert.equal(summary.blocked, 1);
      assert.equal(summary.public, 1);
      assert.equal(summary.skip, 0);

      // Reproducer redacts User B's token by default
      const idorCurl = byPath.get('/api/invoices/1001')?.reproCurl ?? '';
      assert.ok(idorCurl.includes('<REDACTED_USER_B>'));
      assert.ok(!idorCurl.includes(DEMO_TOKENS.bob));
    } finally {
      await demo.close();
    }
  });

  it('skips mutating PATCH when allowMutations is false (default)', async () => {
    const demo = await startDemoServer();
    try {
      const results = await runReplay(demo.requests, {
        authA: demo.authA,
        authB: demo.authB,
        allowMutations: false,
      });
      const patch = results.find((r) => r.method === 'PATCH');
      assert.equal(patch?.verdict, 'SKIP');
      assert.match(patch?.reason ?? '', /allow-mutations/i);
    } finally {
      await demo.close();
    }
  });

  it('strips baked-in Authorization headers from captured requests before replaying as User B / unauth', async () => {
    const demo = await startDemoServer();
    try {
      const receipt = demo.requests.find((r) => r.url.endsWith('/receipt'))!;
      const poisoned = {
        ...receipt,
        headers: { Authorization: `Bearer ${DEMO_TOKENS.alice}` },
      };
      const [res] = await runReplay([poisoned], {
        authA: demo.authA,
        authB: demo.authB,
        probeUnauth: true,
      });
      assert.equal(res?.statusA, 200);
      assert.equal(res?.statusB, 403);
      assert.equal(res?.statusUnauth, 401);
      assert.equal(res?.verdict, 'BLOCKED');
    } finally {
      await demo.close();
    }
  });
});
