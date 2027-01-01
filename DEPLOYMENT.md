# Deployment Guide — Render + Render Sandbox + Ollama Cloud

This app runs on Render. Supabase is the database and auth provider.
Render Sandbox (public beta) verifies code and runs previews.
Ollama Cloud is the AI provider for the pipeline and workflow.

## 1. Environment Variables (Render Dashboard)

Set these on the `sovereign-forge` web service:

| Variable | Purpose |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase admin key (server only) |
| `NEXT_PUBLIC_SITE_URL` | Public app URL, e.g. `https://your-app.onrender.com` |
| `OLLAMA_API_KEY` | Ollama Cloud API key |
| `OLLAMA_BASE_URL` | Default `https://ollama.com/v1` |
| `OLLAMA_MODEL` | Optional planning/default model override |
| `OLLAMA_CODE_MODEL` | Optional codegen model override |
| `OLLAMA_REASONING_MODEL` | Optional polish/analyze model override |
| `RENDER_API_KEY` | Render API key (deploy + sandbox) |
| `RENDER_WORKSPACE_ID` | Render workspace/owner ID (optional) |
| `RENDER_REGION` | Default `oregon` |
| `RENDER_PLAN` | Service plan, default `free` |
| `RENDER_SANDBOX_PLAN` | Sandbox compute plan, default `1c-2g` |
| `RENDER_SANDBOX_TIMEOUT_SECONDS` | Sandbox runtime limit, default `3600` |
| `RENDER_SANDBOX_IDLE_TIMEOUT_SECONDS` | Sandbox idle limit, default `900` |
| `RENDER_WORKER_URL` | Public URL of the Render worker service |
| `WORKER_SHARED_SECRET` | Shared secret for app → worker calls |
| `GITHUB_ACCESS_TOKEN` | GitHub token for export and Render deploy sync |
| `STRIPE_SECRET_KEY` | Stripe secret key |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signing secret |
| `CRON_SECRET` | Bearer secret for `/api/cron/*` routes |

Render sets `RENDER_EXTERNAL_URL`, `RENDER_EXTERNAL_HOSTNAME`, and
`RENDER_GIT_COMMIT` automatically. Do not set them by hand.

## 2. Deploy with the Blueprint

1. Push this repository to GitHub.
2. In Render, choose **New → Blueprint** and select the repository.
3. Render reads `render.yaml` and creates:
   - `sovereign-forge` (Next.js web app)
   - `sovereign-forge-worker` (pipeline worker, code in `railway/`)
4. Fill in the secret environment variables when prompted.
5. After both services are live, set `RENDER_WORKER_URL` on the web service
   to the worker URL.

Manual setup works too:

- Web service build: `npm install && npm run build`
- Web service start: `npm start`
- Worker root directory: `railway`
- Worker build: `npm install && npm run build`
- Worker start: `npm start`
- Health check path: `/api/health` (app), `/health` (worker)

## 3. Database Migrations

Apply migrations to the target Supabase project:

```bash
npx supabase db push
```

Confirm the correct Supabase project ID first. The app does not write schema
changes by itself.

## 4. Pipeline Worker

The worker in `railway/` is unchanged in structure but is now deployed on
Render. It uses Ollama Cloud for all model calls:

```env
OLLAMA_API_KEY=...
OLLAMA_BASE_URL=https://ollama.com/v1
WORKER_SHARED_SECRET=...
SUPABASE_URL=...
SUPABASE_SERVICE_ROLE_KEY=...
```

## 5. Render Sandbox

- `POST /api/sandbox` builds uploaded files in a temporary Render Sandbox.
- `POST /api/sandbox/create` creates a preview sandbox on port 3000 and
  returns its public URL, then saves a deployment record.
- Sandboxes are terminated after verification. Preview sandboxes expire
  after `RENDER_SANDBOX_TIMEOUT_SECONDS`.
- If `RENDER_API_KEY` is missing, verification falls back to local
  structural checks.

## 6. Render Deployments

`POST /api/deploy` with `{ projectId }`:

1. Syncs the project files to a GitHub repository (creating it if needed).
2. Reuses or creates a Render web service named after the project.
3. Triggers a Render deploy and saves the deployment record.
4. `GET /api/deploy?deploymentId=<serviceId>:<deployId>` returns status.

`GITHUB_ACCESS_TOKEN` is required so Render can pull the generated code.

## Security Notes

- Never commit `.env` files.
- Store production secrets in Render environment variables.
- Rotate API keys regularly.
- Use different keys for development and production.
