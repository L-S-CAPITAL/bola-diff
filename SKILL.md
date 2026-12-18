---
name: bola-diff
description: Deterministically verify suspected BOLA/IDOR, BFLA, or missing-authentication vulnerabilities by replaying HTTP requests across User A, User B, and unauthenticated callers via the bola-diff CLI. Use when auditing a running web/API service with test credentials instead of guessing access-control flaws from static source code alone.
---

# bola-diff — Deterministic Access-Control Verification

Use `bola-diff` to confirm or rule out suspected authorization bypasses against a running, authorized target (local dev server, staging environment, or lab instance).

## Safety Rules

1. **Authorized targets only.** Never replay requests against production or third-party systems without explicit user authorization.
2. **Safe methods by default.** Do **not** pass `--allow-mutations` (`POST`, `PUT`, `PATCH`, `DELETE`) without explicit user confirmation, except when running the built-in offline `--demo`.
3. **Never leak credentials.** Pass tokens via environment variables (`BOLA_TOKEN_A`, `BOLA_TOKEN_B`, `BOLA_AUTH_A`, `BOLA_AUTH_B`) and avoid `--show-tokens` in shared output.

## Workflow

1. **Prepare a route list** (YAML/JSON), reuse an existing OpenAPI spec, or accept a `.har` export from the user.
2. **Run in JSON mode** so verdicts can be cited accurately:
   ```bash
   npx bola-diff -i routes.yaml --format json --no-fail
   ```
   *(Or run `npx bola-diff --demo --format json --no-fail` to demonstrate the tool with zero external dependencies.)*
3. **Report verified verdicts only:**
   - `BYPASS` — Replayed as User B (or unauthenticated) and matched User A's response values or leaked User A's sensitive fields. Cite status codes, `valueOverlap`, `leakedFields`, and the redacted `curl` reproducer.
   - `REVIEW` — Partial overlap or ambiguous `2xx` response; inspect manually before claiming a vulnerability.
   - `SCOPED` — Both returned `2xx` with the same schema, but distinct values (e.g. `/api/me`). Not a bypass.
   - `BLOCKED` — Secondary caller received `401`, `403`, or `404`.
   - `PUBLIC` — Unauthenticated caller received the same non-sensitive `2xx` payload (unless `expectedAuth: true`).
   - `SKIP` — Baseline failed or mutating method skipped because `--allow-mutations` was not set.

## Example Output Fields

Each entry in `results` includes `name`, `method`, `url`, `verdict`, `reason`, `statusA`, `statusB`, `statusUnauth`, `schemaSimilarity`, `valueOverlap`, `leakedFields`, and `reproCurl`.
