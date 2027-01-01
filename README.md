# 🧠 Sovereign Forge OS (v3.0.0)

> One prompt. 25 AI agents. A production SaaS, shipped autonomously.

[![Next.js](https://img.shields.io/badge/Next.js-15-black?style=flat-square&logo=next.js)](https://nextjs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue?style=flat-square&logo=typescript)](https://typescriptlang.org)
[![Supabase](https://img.shields.io/badge/Supabase-PostgreSQL-green?style=flat-square&logo=supabase)](https://supabase.com)
[![Render](https://img.shields.io/badge/Host-Render-black?style=flat-square&logo=render)](https://render.com)
[![Ollama](https://img.shields.io/badge/AI-Ollama%20Cloud-orange?style=flat-square)](https://ollama.com)
[![Stripe](https://img.shields.io/badge/Payments-Stripe-blue?style=flat-square&logo=stripe)](https://stripe.com)

Sovereign Forge OS transforms natural language prompts into autonomous, revenue-generating SaaS products using a swarm of specialized AI agents across a 25-phase pipeline — running on Render with Ollama Cloud for AI.

---

## Architecture

```text
Render (Next.js)              Render worker (Node.js)
──────────────────            ──────────────────────────
Auth + credit gate    →  →   25-phase AI pipeline
POST /api/pipeline/start      Ollama Cloud models
Returns 202 instantly         Updates Supabase per phase
~200ms response               Runs until complete

              ↕ shared state

        Supabase (PostgreSQL)
        ┌─────────────────────┐
        │ pipeline_jobs       │
        │ pipeline_phases     │
        │ job_results         │
        │ user_credits        │
        └─────────────────────┘
```

**Why Render?**  
The Render web app handles auth and the credit gate, then hands execution to the Render worker (`/pipeline/execute`). The worker runs the full pipeline asynchronously with Ollama Cloud and updates job state in Supabase. Code checks and previews use Render Sandbox (public beta).

---

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | Next.js 15 App Router, React 19, TypeScript |
| Pipeline Backend | Express worker on Render |
| Database | Supabase PostgreSQL |
| Auth | Supabase SSR Auth |
| Payments | Stripe |
| Monitoring | Sentry, PostHog |
| Deployment | Render (web app + pipeline worker) |

---

## LLM Provider Chain

All pipeline and workflow calls use Ollama Cloud through the OpenAI-compatible API at `https://ollama.com/v1` with `OLLAMA_API_KEY`.

| Role | Default model | Override |
|---|---|---|
| Planning / default | `deepseek-v4.1-flash` | `OLLAMA_MODEL` |
| Codegen | `kimi-k2.7-code` | `OLLAMA_CODE_MODEL` |
| Polish / analyze | `kimi-k3.1-pro` | `OLLAMA_REASONING_MODEL` |

If the selected model fails, the router falls back through other Ollama Cloud models (`glm-5.3-flash`, `gpt-oss:20b`, `mistral-large-4`, `gemma4:31b`).

---

## The 25-Phase Sovereign Pipeline

1. spec-analysis
2. market-research
3. user-persona-definition
4. tech-stack-selection
5. database-schema-design
6. api-architecture
7. auth-flow-design
8. pricing-strategy
9. stripe-integration-plan
10. ui-component-plan
11. landing-page-copy
12. dashboard-layout-design
13. core-api-implementation
14. supabase-rls-policies
15. webhook-handler-implementation
16. ai-feature-design
17. prompt-engineering
18. test-plan
19. error-handling-strategy
20. environment-config
21. deployment-pipeline
22. readme-generation
23. codebase-map
24. launch-checklist
25. deliverable-compilation

---

## The Agent Swarm

The Agent Swarm is the code build engine behind `POST /api/manifest` and `POST /api/swarm`. It is a shared task board in `src/lib/agent-swarm.ts`: agents pull tasks from the board, write the files they own from one shared app spec, and pass the merged files to QA.

### Allowed models

The swarm and the model router use one allowlist: the `ALLOWED_MODELS` environment variable (comma-separated model names). When `ALLOWED_MODELS` is not set, the allowlist is the Ollama catalogue in `src/lib/providers.ts` (`OLLAMA_MODELS`).

- Every model in the allowlist gets one task in every build. No model outside the allowlist is called.
- Planning, codegen, polish, and fallback retries all resolve to a model from the allowlist. A preferred model outside the list is mapped to the allowed model with the same base name, then the same family, then the first allowed model.
- Example `ALLOWED_MODELS`:
  `minimax-m3.1-flash:cloud,deepseek-v4.1-flash:cloud,glm-5.3-flash:cloud,kimi-k3.2-flash:cloud,beam:cloud,mimo-v2.6-flash:cloud,mimo-v2.6-pro:cloud,gpt-oss:120b-cloud,gemma4:31b-cloud`

### How a build runs

1. **Spec:** the plan stage produces the `AppSpec`. The manifest build passes it to `AgentSwarm.executeSwarmBuild()`. Direct `/api/swarm` jobs plan the spec first.
2. **Shared task board:** the swarm lists the target files from the spec (`fileStructure`, `components`, `pages`, plus `src/app/layout.tsx`, `src/app/globals.css`, and `src/app/page.tsx`).
3. **Builder tasks:** every allowed model except the last one gets a builder task with its own file group. Roles are picked from the files: Architect (app shell), Frontend Developer (components and pages), Backend Developer (API routes, `src/lib`, schema). Builders run through a small concurrency pool (`SWARM_CONCURRENCY`, default 3). Each builder returns JSON files and can only write the files assigned to it; other paths are dropped.
4. **QA task:** the last allowed model checks the merged files with `testFiles()`. It repairs only the broken files with `fixBrokenFiles()` (or `fixFiles()` when no `.ts`/`.tsx` path is reported). This reuses the same fix filter as the fix pass.
5. **Post-processing:** `postProcessFiles()` normalizes paths and adds `'use client'` where hooks are used.
6. **Fix pass:** the manifest `generate-build-fix` stage then runs `testFiles()` and a fix pass on the real files, followed by sandbox verification. Only files in the broken list are replaced.

### Task and job records

- `SwarmTask` records `id`, `description`, `role`, `model`, `files`, `status` (`pending`, `running`, `completed`, `failed`), `result`, and `error`. `AgentSwarm.getTasks()` returns the board after a build.
- A failed builder attempt logs the model, attempt number, reason (for example an empty response or a stream error), and retry delay. The wait doubles each retry (`OLLAMA_SWARM_RETRY_BASE_MS`, default 2 s, then 4 s). A builder that fails every attempt logs the failed files.
- The QA task logs its outcome in the build log: no errors, how many errors it found and how many files it fixed, or that QA failed and the merged builder files were kept.
- The manifest log line `Swarm build complete — X/Y tasks finished across N models (...)` lists the models used in that build.
- `POST /api/swarm` queues the same swarm for a `projectId` and `prompt` (optional `webhookUrl`). `GET /api/swarm/status/[jobId]` returns `status`, `files`, and `tasks`. Jobs are stored in `swarm_build_jobs` in Supabase.

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `ALLOWED_MODELS` | `OLLAMA_MODELS` | Comma-separated allowlist of models for the swarm and router |
| `SWARM_CONCURRENCY` | `5` | Builder tasks that run at the same time |
| `OLLAMA_SWARM_MAX_TOKENS` | `12000` | Max tokens per builder task |
| `OLLAMA_SWARM_TIMEOUT_MS` | `90000` | Timeout per builder attempt |
| `OLLAMA_SWARM_ATTEMPTS` | `3` | Attempts per builder task before it fails |
| `OLLAMA_SWARM_RETRY_BASE_MS` | `2000` | Wait before the first retry; doubles for each next retry |
| `OLLAMA_TIMEOUT_MS` | `120000` | Timeout for other streaming calls |

---

## Credit Economy

- No free tier — credits required before first pipeline run
- 1 pipeline run = 10 credits
- Credits purchased via Stripe checkout
- Balance visible in dashboard
- Atomic credit deduction via Supabase RPC (row-locked, race-condition safe)
- Auto-refund if job creation fails before worker handoff
- Stripe webhook adds credits idempotently on successful payment

---

## Pipeline Flow

```text
1. User submits product spec on dashboard
2. POST /api/pipeline/start (Render)
   → Supabase auth check
   → Atomic credit deduction (Supabase RPC)
   → Job created: status = 'queued'
   → POST fired to Render worker /pipeline/execute (fire and forget)
   → 202 + jobId returned

3. Render worker receives job
   → status = 'running'
   → Runs all 25 phases sequentially
   → Each phase stores output
   → Updates current_phase in Supabase

4. Final phase writes final output
   → status = 'complete'
```

**Crash recovery:** Completed phases are tracked in job state and used to resume incomplete runs.

---

## Getting Started

### Prerequisites

- Node.js 22+
- pnpm 9 (`packageManager` is pinned to `pnpm@9.15.9`)
- Supabase project
- Render account with an API key (`RENDER_API_KEY`)
- Render Sandbox access (public beta) on the same Render account
- Ollama Cloud API key (`OLLAMA_API_KEY`)
- GitHub token (`GITHUB_ACCESS_TOKEN`) with access to the target repo, used for Render deploy sync
- Stripe account

### 1. Clone and install

```bash
git clone https://github.com/eugenemcmillian220-ui/build-money-system.git
cd build-money-system
pnpm install
cd railway && npm install && cd ..
```

Install root dependencies from `pnpm-lock.yaml` only. CI runs
`pnpm install --frozen-lockfile`.

### 2. Environment variables

```bash
cp .env.example .env.local
```

**Environment variables found in source (`process.env.*`):**

```env
# Supabase
NEXT_PUBLIC_SUPABASE_URL
NEXT_PUBLIC_SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY

# Render (deployment, worker, sandbox)
RENDER_API_KEY
RENDER_WORKSPACE_ID
RENDER_REGION
RENDER_PLAN
RENDER_WORKER_URL
RENDER_SANDBOX_PLAN
RENDER_SANDBOX_TIMEOUT_SECONDS
RENDER_SANDBOX_IDLE_TIMEOUT_SECONDS

# Ollama Cloud (AI pipeline + workflow)
OLLAMA_API_KEY
OLLAMA_BASE_URL
OLLAMA_MODEL
OLLAMA_CODE_MODEL
OLLAMA_REASONING_MODEL
OLLAMA_EMBED_MODEL

# GitHub (export + Render deploy sync)
GITHUB_ACCESS_TOKEN
GITHUB_DEFAULT_BRANCH

# Stripe
STRIPE_SECRET_KEY
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY
STRIPE_WEBHOOK_SECRET

# App config
NEXT_PUBLIC_SITE_URL
WORKER_SHARED_SECRET
CRON_SECRET
ADMIN_API_KEYS
NODE_ENV
PORT
LOG_LEVEL
SKIP_ENV_VALIDATION

# Optional monitoring
NEXT_PUBLIC_SENTRY_DSN
SENTRY_DSN
NEXT_PUBLIC_POSTHOG_KEY
NEXT_PUBLIC_POSTHOG_HOST
```

Render sets these at runtime: `RENDER_EXTERNAL_URL`, `RENDER_EXTERNAL_HOSTNAME`, `RENDER_GIT_COMMIT`, `PORT`.

### 3. Database setup

```bash
npx supabase db push
```

Migrations:

- 001_add_core_tables.sql
- 20260414_phase19_dao.sql
- 20260415_enable_rls_all_tables.sql
- 20260415_full_empire_upgrade.sql
- 20260415_phase10_economy_rpcs.sql
- 20260415_phase19_dao_rpc.sql
- 20260415_rate_limits.sql
- 20260416_phase22_swarm_mesh.sql
- 20260418_security_fixes.sql
- 20260419_phase23_sovereign_pulse.sql
- 20260420_phase25_vector_memory.sql
- 20260422_manifestations_queue.sql
- 20260424000000_opencode_zen.sql
- 20260506_flowforge.sql
- 20260510_marketplace_analytics.sql
- 20260512_missing_rpcs.sql
- 20260519000100_pipeline_jobs_tables.sql
- 20260519000200_user_credits.sql
- 20260519000300_credit_helpers.sql

### 4. Run locally

```bash
pnpm dev
cd railway && npm run build && npm start
```

Dev and production builds use Turbopack (`next dev --turbopack` and
`next build --turbopack`).

### 5. Deploy on Render

Render deploys from Git. Push the repo to GitHub first, then deploy with the
Blueprint file `render.yaml`.

1. Create a new Blueprint in the Render dashboard and select `render.yaml`.
2. Set the environment variables marked `sync: false`:
   - `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
   - `OLLAMA_API_KEY` (base URL defaults to `https://ollama.com/v1`)
   - `RENDER_API_KEY`, `RENDER_WORKSPACE_ID`
   - `GITHUB_ACCESS_TOKEN`
   - `WORKER_SHARED_SECRET`, `RENDER_WORKER_URL`
   - `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `CRON_SECRET`
3. Apply the Blueprint. Render creates two services:
   - `sovereign-forge` — Next.js web app (`/api/health` health check)
   - `sovereign-forge-worker` — pipeline worker from `railway/` (`/health` health check)
4. Set `NEXT_PUBLIC_SITE_URL` to the public URL of `sovereign-forge`.
5. Set `RENDER_WORKER_URL` to the public URL of `sovereign-forge-worker`.

**Render Sandbox (public beta)**  
Generated code checks and previews run in Render Sandbox via the Render REST API.
The app uses `RENDER_API_KEY` to create a sandbox, upload files, run commands,
open port 3000, and terminate the sandbox. If `RENDER_API_KEY` is missing or the
API fails, the app falls back to local structural validation.

**Note:** the app and worker read `GITHUB_ACCESS_TOKEN` for deploy sync. If the
project secret is named `GITHUB_TOKEN`, copy its value into `GITHUB_ACCESS_TOKEN`
in the Render dashboard.

---

## Database Schema

### pipeline_jobs
Tracks every pipeline run.

### pipeline_phases
One row per phase output.

### job_results
Final compiled deliverable.

### user_credits
Credit balances and deduction helpers.

---

## Project Structure

```text
src/app/
  api/*
  app/
  auth/
  dashboard/
  flowforge/
  login/
  pricing/
  signup/

src/lib/
  actions/
  agents/
  api/
  flowforge/
  manifest/
  prompts/
  supabase/

railway/
  lib/
  pipeline/
  server.ts
  railway.toml

supabase/migrations/
  *.sql

Root docs/config:
  README.md
  DEPLOYMENT.md
  CODEBASE.md
  package.json
  sentry.client.config.ts
  LICENSE
```

---

## Monitoring

- Sentry (`@sentry/nextjs`, client config stub points to `instrumentation-client.ts`)
- PostHog (`posthog-js` dependency)

---

## Security

- Render pipeline worker endpoint checks `Authorization: Bearer ${WORKER_SHARED_SECRET}`.
- Worker CORS origin is restricted via `NEXT_PUBLIC_SITE_URL`.
- Supabase service role key is used server-side.
- `/api/cron/*` routes require `Authorization: Bearer <CRON_SECRET>` and fail closed when `CRON_SECRET` is not set (see `docs/CRON_SECURITY.md`).
- Middleware public routes: `/`, `/login`, `/signup`, `/pricing`, `/auth/callback`, `/docs/*`, the health endpoints, webhooks, `/api/manifest/worker`, and self-authenticated `/api/cron/*` routes.
- No banned providers are used in the runtime provider chain.

---

## License

MIT License.

---

**Sovereign Forge OS v3.0.0** · *From Idea To Revenue. Autonomously.*

### Scheduled pipeline cleanup

Use `.github/workflows/pipeline-cleanup-cron.yml` to run `/api/cron/pipeline-cleanup` on a 30-minute schedule, or add a Render cron job that calls the same URL.

Required repository secrets:

- `CRON_PIPELINE_CLEANUP_URL` (example: `https://<your-app>.onrender.com/api/cron/pipeline-cleanup`)
- `CRON_SECRET` (must match the app's `CRON_SECRET` env var)

The workflow runs every 30 minutes and can also be run manually from the Actions tab.
