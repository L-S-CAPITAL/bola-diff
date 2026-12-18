# bola-diff

**Deterministic authorization replay CLI (and agent skill) for proving BOLA/IDOR and BFLA bypasses — without opening Burp Suite.**

> _Record a 10–15s terminal GIF of `npx bola-diff --demo` and replace this line before launch._

Naive scripts flag every `200 OK` as a bug (false-positiving on `/api/me` and `/api/health`). `bola-diff` replays your captured requests across **User A (baseline)**, **User B (secondary)**, and **unauthenticated**, then compares **HTTP status**, **JSON schema similarity**, **leaf value overlap**, and **exact sensitive-field leaks** to output a deterministic verdict: `BYPASS`, `REVIEW`, `SCOPED`, `BLOCKED`, `PUBLIC`, or `SKIP`.

- **Zero API keys, one runtime dependency** (`yaml`). Built on Node's native `fetch`, `node:http`, and `node:test`.
- **Safe by default:** mutating methods (`POST`, `PUT`, `PATCH`, `DELETE`) are skipped unless `--allow-mutations` is explicitly passed. Tokens are redacted in reproducer commands unless `--show-tokens` is set.
- **Built-in vulnerable demo:** `npx bola-diff --demo` spins up a local `127.0.0.1` server (3 real bugs + 3 safe controls), runs the replay matrix, and shuts down cleanly.
- **Agent-ready:** ships with [`SKILL.md`](./SKILL.md) so coding agents can verify suspected access-control flaws live instead of guessing from source code.

---

## Quickstart (10 seconds)

```bash
npx bola-diff --demo
```

The demo spins up an ephemeral localhost API with 6 endpoints:
- `GET /api/invoices/1001` — Horizontal IDOR (User B reads Alice's invoice) → **`BYPASS`**
- `GET /api/admin/users` — Vertical BFLA (regular user reads admin list) → **`BYPASS`**
- `PATCH /api/users/1/profile` — Cross-user write (User B modifies Alice's profile) → **`BYPASS`**
- `GET /api/me` — Properly self-scoped (`200 OK` for both, distinct user values) → **`SCOPED`**
- `GET /api/invoices/1001/receipt` — Properly enforced (`403` for User B, `401` unauth) → **`BLOCKED`**
- `GET /api/health` — Identical non-sensitive response for all callers → **`PUBLIC`**

---

## Usage

```bash
# YAML / JSON route list (see examples/routes.yaml)
bola-diff -i examples/routes.yaml \
  --token-a "$ALICE_TOKEN" \
  --token-b "$BOB_TOKEN"

# Browser HAR 1.2 export (static assets skipped automatically)
bola-diff -i capture.har \
  --cookie-a "session=alice_sid" \
  --cookie-b "session=bob_sid"

# OpenAPI 3.x / Swagger 2.0 spec with path param overrides
bola-diff -i openapi.yaml \
  --base-url http://localhost:3000 \
  --param id=1001 \
  --auth-a "X-API-Key: alice-key" \
  --auth-b "X-API-Key: bob-key"

# Include mutating endpoints (opt-in) and emit Markdown for a PR comment
bola-diff -i routes.yaml --token-a "$A" --token-b "$B" \
  --allow-mutations \
  --format markdown
```

You can also supply credentials via environment variables (`BOLA_AUTH_A`, `BOLA_AUTH_B`, or `BOLA_TOKEN_A`, `BOLA_TOKEN_B`) to keep secrets out of shell history.

### CLI Options

| Flag | Description |
| :--- | :--- |
| `-i, --input <file>` | Route file (`.yaml`/`.yml`/`.json`), HAR 1.2 (`.har`), or OpenAPI 3.x / Swagger 2.0 spec |
| `--demo` | Run against the built-in local vulnerable API (`127.0.0.1:0`) |
| `--base-url <url>` | Override base URL for relative paths or OpenAPI servers |
| `--token-a <tok>` / `--token-b <tok>` | Bearer tokens for User A (owner/baseline) and User B (secondary) |
| `--cookie-a <val>` / `--cookie-b <val>` | `Cookie` header values for User A and User B |
| `--auth-a <Header: val>` / `--auth-b <Header: val>` | Custom auth header (e.g. `X-API-Key: ...`) |
| `--param <key=val>` | Substitute OpenAPI path parameters (repeatable) |
| `--ignore-field <name>` | Ignore volatile JSON leaf fields during value diffing (repeatable; defaults include `timestamp`, `request_id`, `requestId`, `trace_id`, `traceId`, `nonce`, `date`) |
| `--allow-mutations` | Replay `POST`/`PUT`/`PATCH`/`DELETE` requests (skipped by default on real targets) |
| `--include-static` | Include static assets (`.js`, `.css`, images, fonts) when loading `.har` files |
| `--no-unauth` | Skip the unauthenticated probe |
| `--timeout <ms>` | Per-request timeout in ms (default: `10000`) |
| `--concurrency <n>` | Max concurrent endpoints to replay (default: `4`) |
| `--format <fmt>` | Output format: `terminal` (default), `markdown`, or `json` |
| `--show-tokens` | Include real auth tokens in printed `curl` reproducers (redacted by default) |
| `--no-fail` | Always exit `0` even when confirmed bypasses are found |

### Exit Codes

| Code | Meaning |
| :--- | :--- |
| `0` | No `BYPASS` findings (or `--no-fail` set) |
| `1` | Invalid CLI arguments, parse error, or runtime failure |
| `2` | One or more `BYPASS` findings detected (use directly as a CI gate) |

---

## How `bola-diff` Compares

| Capability | `curl` / status loop | Burp Autorize | `bola-diff` |
| :--- | :---: | :---: | :---: |
| Headless / CI / GitHub Actions | Yes | No (GUI) | Yes |
| Distinguishes `/api/me` (`200` scoped) from IDOR (`200` leak) | No | Partial (length) | Yes (schema + leaf value overlap + sensitive-field matching) |
| HAR + OpenAPI + YAML input | No | Proxy capture | Yes |
| Built-in offline `--demo` | No | No | Yes |
| Coding-agent `SKILL.md` wrapper | No | No | Yes |

---

## Route File Format (`examples/routes.yaml`)

```yaml
baseUrl: http://localhost:3000
requests:
  - name: Read Alice invoice
    method: GET
    url: /api/invoices/1001
    expectedAuth: true
  - name: List admin users
    method: GET
    url: /api/admin/users
  - name: Update Alice profile
    method: PATCH
    url: /api/users/1/profile
    headers:
      Content-Type: application/json
    body: '{"displayName":"updated"}'
```

---

## Using with Coding Agents

Point Claude Code, Cursor, Codex, or Gemini CLI at [`SKILL.md`](./SKILL.md). Whenever an audit flags a suspected IDOR/BOLA/BFLA, the agent invokes `bola-diff --format json` against the running app with test credentials and reports only verified evidence.

---

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
npm run demo
```

---

## Authorized Use Only

`bola-diff` is a defensive verification tool for testing applications you own or have explicit written authorization to test. Always use isolated staging/test accounts and obtain explicit permission before passing `--allow-mutations`.

## License

[MIT](./LICENSE) © 2026 Tobias Hall
