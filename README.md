# MindCare backend

NestJS + Prisma (PostgreSQL) API for MindCare, a mental-health **screening support** platform. It is not a diagnostic tool: every result carries a non-diagnostic disclaimer.

Two independent screening systems:

- **QDSS / DASS21** — group-decision consensus over expert preferences, calibrated with a genetic algorithm per expert group (and globally).
- **DASS42 Mamdani** — fuzzy rule-based inference over rules authored by credentialed experts within a group. Fails closed: invalid or conflicting rules never produce a partial or fallback result.

## Roles

| Role   | Can                                                                                                                                                  |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Guest  | Run QDSS (global or an eligible published group) and DASS42 (eligible published group). Nothing is stored.                                           |
| USER   | Same as guest, plus an optional private history encrypted on the client with user-held keys.                                                         |
| EXPERT | Upload STR/SIP credentials, maintain profile and DASS21 preferences, join groups, author DASS42 rules, resolve rule conflicts, calibrate group QDSS. |
| ADMIN  | Review expert credentials, manage global QDSS calibration, notify rule-conflict participants. Admins never edit or approve expert rules.             |

## Stack

Node.js, NestJS 11, Prisma 7 with the `pg` adapter, PostgreSQL, Passport JWT (session-bound access tokens, rotating refresh tokens), class-validator, Swagger, Helmet, `@nestjs/throttler`, `@nestjs/terminus`, `@nestjs/schedule`, Nodemailer.

## Source layout

```text
src/
  app.module.ts      composition root: api audiences + jobs + runtime config
  api/               HTTP layer; one folder per audience, mirroring the URL tree
    common/          guards and strategies (auth/), GlobalExceptionFilter + @ErrorPolicy (errors/),
                     rate limit, privacy middleware, pipes, Swagger helpers, response interceptor,
                     DTOs shared by several audiences (dto/<area>/)
    public/          auth, references, public group listing, guest/account screenings
    account/         the signed-in account's own data (encrypted history)
    expert/          EXPERT routes: profile, credentials, preferences, groups (+ rules, conflicts, QDSS)
    admin/           ADMIN routes: credential review, global QDSS, conflict oversight
    health/          liveness and readiness probes
  domain/            business logic per area; Nest modules with providers only, no controllers
    identity/  reference-data/  credentials/  expert/  preferences/  groups/
    rules/ (+ conflicts/)  rule-conflicts/  qdss/  dass42/  screening/  history/
  jobs/              scheduled work (ScheduleModule is registered only here)
  infrastructure/    config validation, Prisma (service, withTransaction, generated client), mail
  shared/            framework-free code: wire contracts used by server and SDK, role enum, utils
  client-sdk/        browser-only history/screening SDK; not part of the server build
prisma/              schema.prisma, models/*.prisma, migrations/
```

Dependency rules, enforced by `pnpm lint:check` (`eslint.config.mjs`, specs are exempt); `src/domain/domain-dependencies.spec.ts` keeps the domain graph acyclic:

| Layer            | May import                                                                     |
| ---------------- | ------------------------------------------------------------------------------ |
| `api/<audience>` | `api/common`, `domain`, `infrastructure`, `shared`                             |
| `api/common`     | `domain`, `infrastructure`, `shared` (never an audience)                       |
| `domain`         | other domain folders (acyclic), `infrastructure`, `shared`                     |
| `jobs`           | `domain`, `infrastructure`, `shared`                                           |
| `infrastructure` | `shared`                                                                       |
| `shared`         | nothing project-internal, no `@nestjs/*`                                       |
| `client-sdk`     | `shared/contracts` only (checked with `tsconfig.client-sdk.json`, DOM, strict) |

Conventions:

- One controller class per `*.controller.ts`. Request/response classes are `*Dto` (queries `*Query`) in the audience's `dto/`, or in `api/common/dto/<area>/` when more than one audience uses them.
- Each domain owns one `<domain>.types.ts`. Service inputs are domain interfaces (`*Input`, `*Filter`); HTTP DTOs `implements` them, so a DTO change that breaks a domain input fails to compile.
- Transactions go through `withTransaction(prisma, work, policy)`; each domain keeps its policy (isolation, retries, 409/503 wording) next to its persistence helpers.
- Error rendering is centralised in `GlobalExceptionFilter`; controllers that must redact (`auth`, `history`, `screening`) declare `@ErrorPolicy(...)`.
- `test/app-composition.e2e-spec.ts` boots the real `AppModule` graph; `src/domain/domain-modules.spec.ts` and `src/api/api-modules.spec.ts` check module isolation and that each audience only serves its own paths.

## Prerequisites

- Node.js 24 (`.nvmrc`) and pnpm 10 (`corepack enable` picks the version from `packageManager`)
- Docker Desktop (recommended) for PostgreSQL and Mailpit, or your own PostgreSQL and SMTP sink

Line endings are LF everywhere (`.gitattributes`, `.editorconfig`, Prettier). After pulling this change on Windows, re-checkout or run `pnpm format` once if your editor still shows CRLF.

## Setup

```bash
pnpm install
cp .env.example .env          # then fill in the placeholders
docker compose up -d postgres mailpit   # local database + mail sink (optional)
pnpm exec prisma generate
pnpm db:migrate               # applies migrations to the database in DATABASE_URL
pnpm seed:references --apply  # DASS21/DASS42 reference catalogs (idempotent)
```

With the compose database use `DATABASE_URL=postgresql://mindcare:mindcare@127.0.0.1:5432/mindcare` and `MAIL_HOST=127.0.0.1`, `MAIL_PORT=1025` (Mailpit UI: http://localhost:8025). Prefer `127.0.0.1` over `localhost`: on some Windows setups `localhost` resolves to IPv6 `::1`, which Docker does not forward.

`.env` is git-ignored. Never commit real secrets. Configuration is validated at startup; an invalid key stops the app and is reported by name only.

There is no public administrator registration. The first ADMIN account currently has to be created directly in the database by an operator; a dedicated CLI is planned.

## Run

```bash
pnpm start:dev      # watch mode on PORT (default 3000)
pnpm build          # runs prisma generate, then nest build (copies mail templates; excludes client-sdk)
pnpm start:prod     # node dist/main
```

Swagger UI is served at `/docs` when `SWAGGER_MODE=public` (the default outside production).

### Production profile

`NODE_ENV=production` is supported and assumes the first deployment layout: the frontend and the API on one origin behind a single TLS-terminating reverse proxy.

| Setting                                         | Production default         | Effect                                                                                 |
| ----------------------------------------------- | -------------------------- | -------------------------------------------------------------------------------------- |
| `CORS_ORIGIN`                                   | none (same-origin)         | No CORS headers; set https origins (comma list) only for a separate frontend origin    |
| `TRUST_PROXY_HOPS`                              | 0 (set 1 behind the proxy) | Express trusts that many `X-Forwarded-For` hops; rate limits key on the real client IP |
| `SWAGGER_MODE`                                  | `off`                      | `/docs`, `/docs-json` and `/docs-yaml` return 404                                      |
| `ACCESS_TOKEN_TTL_SECONDS` / `SESSION_TTL_DAYS` | 900 / 7                    | Access token and refresh session lifetimes                                             |
| `DB_POOL_MAX` / `DB_STATEMENT_TIMEOUT_MS`       | 10 / 15000                 | Connection pool size; per-statement and idle-in-transaction timeout                    |

Production also requires `https://` for `FRONTEND_URL` and every CORS origin, sends HSTS (1 year, subdomains) and Helmet's default strict CSP. The reference seeder still refuses `NODE_ENV=production` (ingestion needs its own authorization policy), so production migrations run `prisma migrate deploy` only; seed reference data separately until that policy exists. Secrets, TLS, backups and point-in-time recovery are provider configuration, not part of this repository.

Try the profile locally (synthetic values, Swagger off, HSTS on):

```bash
docker compose -f docker-compose.yml -f docker-compose.production.yml up -d --build --wait api
```

### HTTP API conventions

- Every route lives under `/api/v1` (`API_BASE_PATH` in `src/shared/contracts/api.ts`); only the probes `/health/live` and `/health/ready` are unversioned.
- No `/me` routes: the caller is implied by the access token. Own resources are `/api/v1/account/...` (history) and `/api/v1/expert/...` (profile, preferences, credentials, groups, group invitations, leadership transfers, DASS42 rules, notifications).
- Every error body is `{ statusCode, code, message[], error }`. `code` is stable and catalogued in `src/shared/contracts/error-codes.ts` (`ErrorCode` in the OpenAPI document); clients branch on `code`, never on `message`. A service may set a catalogued code explicitly with `new HttpException({ message, code }, status)`; history and screening routes always use their fixed, redacted code per status.
- Action rate limits are declared on the handler with `@RateLimit('login' | 'register' | ...)`; the no-store/body-bound privacy middleware is mounted at the controller's own base path (`PRIVACY_BOUNDARIES` in `src/api/app.setup.ts`). Renaming a route therefore cannot silently drop either.

### Secrets and key rotation

JWT signing keys and the credential encryption key are key rings (`JWT_ACCESS_KEYS`, `JWT_REFRESH_KEYS`, `CREDENTIAL_ENCRYPTION_KEYS`, each `kid:secret,...`, newest first). Tokens carry the key id in their header and sealed values start with `v2.<kid>.`, so a new key can be introduced without logging anyone out, and `pnpm credentials:reencrypt [--apply]` moves stored credential data to the new key before the old one is removed. Without a ring, the existing single secrets keep working as key `k0`. Procedure: [docs/runbooks/key-rotation.md](docs/runbooks/key-rotation.md).

### Observability

- **Request id.** Every response carries `X-Request-Id` and every error body a `requestId`. Behind a trusted proxy (`TRUST_PROXY_HOPS` > 0) an incoming UUID `X-Request-Id` is reused; otherwise a new one is generated. Quote it when reporting a problem.
- **Logs.** JSON on stdout (pino via `nestjs-pino`, level `LOG_LEVEL`). One access line per request with an allow-list only: `requestId, method, route` (template, never the URL), `status, durationMs, role, userIdHash, errorCode`. Query strings, headers, bodies, IPs and tokens are never logged; application log calls use constant messages and carry the request id.
- **Metrics.** `METRICS_PORT` (unset/0 = off) serves Prometheus `GET /metrics` on a separate port that must not be published: `http_request_duration_seconds{route,method,status}`, `rate_limit_rejections_total{limit}`, `rate_limit_store_errors_total{outcome}`, `job_runs_total{job,result}`, `jobs_enqueued_total{type}`, `job_duration_seconds{type}`, `job_queue_lag_seconds{type}`, `job_queue_depth{type,status}`, `email_send_failures_total`, `security_events_total{type,stored}` and default process metrics. The compose stack enables it on 9464 inside the network.
- **Security events.** `SecurityEvent` rows for sign-in success/failure/rate limiting, refresh-token reuse, session revocation, password reset request/completion, email verification and admin credential review. Stored: event type, actor/subject user ids, request id, an HMAC of the client IP and a user-agent family (`browser`, `mobile`, `cli`, `other`) — never emails, tokens or raw IPs. Deleted after `SECURITY_EVENT_RETENTION_DAYS` (default 365). Recording never fails a request. A read API for admins comes with admin MFA (Phase 5).

### Background jobs and email

- **Every email goes through a queue (outbox).** Registration, resend-verification, forgot-password and credential reminders only insert a row in the `Job` table (in the same transaction as the account change); no request waits for SMTP or loses an email when it fails. The job holds ids only; the worker reads the current address and name and issues the link token when it sends, so a retried email carries a fresh token and the old one stops working.
- **Retries.** A failed send is retried after 1 min, 5 min, 30 min, 2 h and 6 h (±20 %); after 6 attempts the job is `DEAD`, `job_runs_total{result="dead"}` increases and a `EMAIL_DELIVERY_FAILED` security event is recorded. Re-queue procedure: `docs/runbooks/jobs.md`.
- **Workers.** `APP_ROLE=all` (default) runs the worker inside the API process; that is what compose and CI use. For separate processes run `APP_ROLE=api` for HTTP and `APP_ROLE=worker` with `node dist/jobs/worker/worker.main.js` (same image). Workers claim jobs with `FOR UPDATE SKIP LOCKED` and hold a 60 s lease they renew; a job of a crashed worker returns to the queue when its lease expires. Any number of workers can run.

### Running more than one instance

- **Rate limits are shared.** Counters live in PostgreSQL (UNLOGGED table `RateLimitBucket`, updated atomically by the `rate_limit_hit()` function), so every instance enforces one quota. Keys are SHA-256 hashes; no IP or email is stored.
- **Per-account limits.** Login (`RATE_LIMIT_LOGIN_ACCOUNT`, default 10) and register / forgot-password / resend-verification (`RATE_LIMIT_EMAIL_ACCOUNT`, default 5) are also limited per submitted email, whatever the client IP. The 429 body is the same for existing and unknown addresses.
- **Sign-in requires a verified email** for USER and EXPERT accounts: a correct password on an unverified email returns `403` with code `EMAIL_NOT_VERIFIED` (a wrong password stays a generic `401`), and a refresh of such a session is refused. Completing a password reset also verifies the email, since the reset link proves the mailbox. ADMIN accounts are provisioned by operators and are not gated.
- **Registration does not reveal accounts.** `POST /auth/{user,expert}/register` always answers `201` with the same body and no data. A new or unverified address receives a verification link; an already verified address receives an "account exists" notice with a sign-in link instead of a `409`. The password is hashed in both cases so the timing matches.
- **If the counter store is unavailable**, general traffic and screenings continue; login, registration, forgot-password, resend-verification, refresh and credential upload return 503 `UNAVAILABLE`.
- **Scheduled work runs on one instance at a time.** The credential maintenance job (in the worker role) takes a lease row (`JobLease`) each tick; other instances skip. A lease of a crashed instance expires after 10 minutes. The same tick deletes expired rate-limit buckets.
- **Credential documents** must use object storage (`STORAGE_DRIVER=s3`) with more than one instance; `local` keeps them under `.private/` on one machine. `pnpm storage:migrate [--apply]` copies existing documents to the bucket and verifies each copy.

### Run with Docker

```bash
docker compose up --build     # postgres, mailpit, rustfs, one-shot migrate+seed, API on :3000
```

The `api` service reads `.env` (optional) and overrides `DATABASE_URL` and the SMTP host, port and TLS mode to the compose services. **Email goes to Mailpit, not to real inboxes**: open http://localhost:8025 to read verification and reset links. To send through the real SMTP server in `.env` instead (only to addresses you own):

```bash
docker compose -f docker-compose.yml -f docker-compose.smtp.yml up -d api
```

Set `FRONTEND_URL` to the frontend (`http://localhost:3001` for `mind-care-fe`), never to the API's own port, or the links in those emails open the API.

Credential documents persist in the `credentials` volume (`STORAGE_DRIVER=local`); `rustfs` is an S3-compatible store on `127.0.0.1:9100` (console 9101) for the tests and for trying `STORAGE_DRIVER=s3`. Metrics are served on port 9464 inside the compose network only. The runtime image defaults to `NODE_ENV=production`; the compose stack sets `development` explicitly, and `docker-compose.production.yml` switches it to the production profile.

## Quality checks

```bash
pnpm typecheck      # tsc --noEmit for the server, strict DOM check for client-sdk
pnpm lint:check     # eslint without auto-fix
pnpm format:check   # prettier --check
pnpm test           # every unit and in-memory e2e spec (root jest.config.cjs)
pnpm test:cov       # same with coverage in coverage/
pnpm test -- src/domain/identity          # focus on one area (any path pattern)
```

`pnpm test` never contacts a real database, SMTP server or network. On machines with little free memory (for example with Docker running) add `--maxWorkers=2`.

### Real-PostgreSQL tests

Add the test-only variables from `.env.example` to your `.env` once:

```dotenv
DB_TEST_DATABASE_URL=postgresql://mindcare:mindcare@127.0.0.1:5432/mindcare_test
SHADOW_DATABASE_URL=postgresql://mindcare:mindcare@127.0.0.1:5432/mindcare_shadow
```

Then:

```bash
docker compose up -d postgres rustfs   # PostgreSQL (creates mindcare_test/_shadow) + S3-compatible storage
pnpm test:db
```

A value set in the shell overrides `.env` (PowerShell: `$env:DB_TEST_DATABASE_URL="..."`; bash: `DB_TEST_DATABASE_URL=... pnpm test:db`). The object-storage tests use the compose RustFS by default; `S3_TEST_ENDPOINT`, `S3_TEST_ACCESS_KEY` and `S3_TEST_SECRET_KEY` override it.

`test:db` **drops and recreates** the database in `DB_TEST_DATABASE_URL` (`prisma migrate reset`), seeds reference data, then runs `test/db/**/*.db-spec.ts`: refresh-token races, password-reset revocation, serializable retries, row and advisory locks, reminder leases, history vault concurrency, seeder idempotency, rate limits and job leases shared by two instances, security events, the object-store contract (local and S3), storage migration and a full credential key rotation. It refuses any database whose name does not end in `_test` and never uses `DATABASE_URL`.

### Migrations and API contract

```bash
pnpm db:drift        # prisma/ schema == prisma/migrations (uses SHADOW_DATABASE_URL)
pnpm openapi:check   # rebuilds and fails if docs/openapi.json is stale
```

Regenerate the committed contract with `pnpm build && pnpm openapi:generate` whenever controllers or DTOs change.

## Continuous integration

`.github/workflows/ci.yml` runs on every pull request and on pushes to `master`:

| Job          | Checks                                                                                                                                                                                                               |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| quality      | typecheck, lint, format, all tests with coverage                                                                                                                                                                     |
| database     | migrations on an empty PostgreSQL 16, drift check, seeder twice, `test:db` against PostgreSQL and RustFS                                                                                                             |
| api-contract | `docs/openapi.json` up to date; breaking changes vs. the base branch (accept with the `breaking-change` label)                                                                                                       |
| image        | builds `runtime` and `migrator` images, starts the compose stack with `docker/smoke.env`, probes `/health/ready`, then restarts the API in the production profile and checks HSTS, `/docs` 404 and a versioned route |
| audit        | blocks on high or critical production advisories                                                                                                                                                                     |

Dependabot (`.github/dependabot.yml`) opens weekly npm and monthly Actions/Docker update PRs.

### Dependency security exceptions

`pnpm audit` must stay clean. Current measures in `package.json` → `pnpm`:

- `overrides`: `multer`, `glob` and `minimatch` are forced to patched versions until the packages that depend on them update.
- `overrides`: `@prisma/config>effect` is raised to `^3.22.1` for GHSA-7589-6fvf-x4pw (ReDoS in `Schema.TemplateLiteral`). `@prisma/config` 7.10.1 pins `effect` 3.20.0 exactly. Only the Prisma CLI loads it (reading `prisma.config.ts` for `generate` and `migrate`); the running API never does. Remove the override once a Prisma 7.x release depends on `effect` ≥ 3.22.1.
- `patchedDependencies`: `deepmerge@4.3.1` (pulled in by Jest and the Nest CLI) is patched in `patches/` to drop `__proto__`, `constructor` and `prototype` keys, because no upstream release fixes GHSA-gcqx-w48m-w2h4. That GHSA is listed in `auditConfig.ignoreGhsas` only because the version number cannot change.

When Dependabot brings versions that fix these upstream, remove the matching override, patch and ignore entry.

## Privacy rules for contributors

- Never log, persist, cache or send to analytics any screening answer or result of a guest.
- Never log credential numbers, documents, tokens, passwords or request bodies.
- History content is encrypted on the client; the server must never hold a key that can decrypt it.
- No screening-result notifications to third parties.

## License

UNLICENSED — private project.
