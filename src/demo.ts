import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AuthCredentials, ReplayRequest } from './types.js';

export const DEMO_TOKENS = {
  alice: 'demo-alice-admin-token',
  bob: 'demo-bob-member-token',
} as const;

interface DemoUser {
  id: number;
  email: string;
  displayName: string;
  role: 'admin' | 'member';
  plan: string;
  api_key: string;
}

const USERS: Record<number, DemoUser> = {
  1: {
    id: 1,
    email: 'alice@acme.test',
    displayName: 'Alice Chen',
    role: 'admin',
    plan: 'enterprise',
    api_key: 'sk_live_alice_9f8e7d6c',
  },
  2: {
    id: 2,
    email: 'bob@acme.test',
    displayName: 'Bob Patel',
    role: 'member',
    plan: 'starter',
    api_key: 'sk_live_bob_1a2b3c4d',
  },
};

const INVOICES: Record<string, { id: number; owner_id: number; email: string; amount: number; card_last4: string }> = {
  '1001': {
    id: 1001,
    owner_id: 1,
    email: 'alice@acme.test',
    amount: 4200,
    card_last4: '4242',
  },
};

function authenticate(req: IncomingMessage): DemoUser | null {
  const auth = req.headers.authorization ?? '';
  if (auth === `Bearer ${DEMO_TOKENS.alice}`) return USERS[1] ?? null;
  if (auth === `Bearer ${DEMO_TOKENS.bob}`) return USERS[2] ?? null;
  return null;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const method = (req.method ?? 'GET').toUpperCase();
  const user = authenticate(req);

  // Public health endpoint (control)
  if (method === 'GET' && url.pathname === '/api/health') {
    sendJson(res, 200, { status: 'ok', service: 'bola-diff-demo', timestamp: new Date().toISOString() });
    return;
  }

  // Properly self-scoped endpoint (control — 200 for both, distinct values)
  if (method === 'GET' && url.pathname === '/api/me') {
    if (!user) return sendJson(res, 401, { error: 'unauthorized' });
    sendJson(res, 200, {
      user_id: user.id,
      email: user.email,
      displayName: user.displayName,
      plan: user.plan,
    });
    return;
  }

  // VULN 1: Horizontal IDOR (BOLA) — missing owner check
  if (method === 'GET' && url.pathname === '/api/invoices/1001') {
    if (!user) return sendJson(res, 401, { error: 'unauthorized' });
    sendJson(res, 200, INVOICES['1001']);
    return;
  }

  // Properly enforced endpoint (control — 403 for non-owner)
  if (method === 'GET' && url.pathname === '/api/invoices/1001/receipt') {
    if (!user) return sendJson(res, 401, { error: 'unauthorized' });
    const inv = INVOICES['1001'];
    if (!inv || inv.owner_id !== user.id) return sendJson(res, 403, { error: 'forbidden' });
    sendJson(res, 200, { receipt_id: 'rcpt_1001', invoice_id: inv.id, amount: inv.amount });
    return;
  }

  // VULN 2: Vertical BFLA — checks auth, forgets role === 'admin'
  if (method === 'GET' && url.pathname === '/api/admin/users') {
    if (!user) return sendJson(res, 401, { error: 'unauthorized' });
    sendJson(res, 200, {
      users: Object.values(USERS).map((u) => ({
        user_id: u.id,
        email: u.email,
        role: u.role,
        api_key: u.api_key,
      })),
    });
    return;
  }

  // VULN 3: Cross-user write (BOLA PATCH) — missing owner check
  if (method === 'PATCH' && url.pathname === '/api/users/1/profile') {
    if (!user) return sendJson(res, 401, { error: 'unauthorized' });
    const raw = await readBody(req);
    let patch: Record<string, unknown> = {};
    try {
      patch = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      return sendJson(res, 400, { error: 'invalid json' });
    }
    const target = USERS[1];
    if (!target) return sendJson(res, 404, { error: 'not found' });
    // Stateless echo so concurrent demo runs stay deterministic
    sendJson(res, 200, {
      updated: true,
      user_id: target.id,
      email: target.email,
      displayName: typeof patch['displayName'] === 'string' ? patch['displayName'] : target.displayName,
    });
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

export interface DemoServer {
  baseUrl: string;
  authA: AuthCredentials;
  authB: AuthCredentials;
  requests: ReplayRequest[];
  close: () => Promise<void>;
}

export async function startDemoServer(): Promise<DemoServer> {
  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const requests: ReplayRequest[] = [
    {
      name: 'Read Alice invoice (IDOR)',
      method: 'GET',
      url: `${baseUrl}/api/invoices/1001`,
      headers: {},
      expectedAuth: true,
    },
    {
      name: 'List admin users (BFLA)',
      method: 'GET',
      url: `${baseUrl}/api/admin/users`,
      headers: {},
      expectedAuth: true,
    },
    {
      name: 'Update Alice profile (BOLA write)',
      method: 'PATCH',
      url: `${baseUrl}/api/users/1/profile`,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'overwritten' }),
      expectedAuth: true,
    },
    {
      name: 'Read own profile (self-scoped)',
      method: 'GET',
      url: `${baseUrl}/api/me`,
      headers: {},
      expectedAuth: true,
    },
    {
      name: 'Read invoice receipt (enforced)',
      method: 'GET',
      url: `${baseUrl}/api/invoices/1001/receipt`,
      headers: {},
      expectedAuth: true,
    },
    {
      name: 'Health check (public)',
      method: 'GET',
      url: `${baseUrl}/api/health`,
      headers: {},
    },
  ];

  return {
    baseUrl,
    authA: { headers: { Authorization: `Bearer ${DEMO_TOKENS.alice}` } },
    authB: { headers: { Authorization: `Bearer ${DEMO_TOKENS.bob}` } },
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
