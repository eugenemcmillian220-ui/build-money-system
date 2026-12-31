# API Documentation

## Overview

The AI App Builder provides a comprehensive REST API for all 25 phases of autonomous application development.

## Base URL

```
https://your-app.vercel.app/api
```

## Authentication

Most endpoints use Supabase authentication. Browser requests send the Supabase session cookie set by the Supabase client. Server-to-server callers should use the self-authenticated routes listed below.

### Public routes

These routes bypass the middleware session redirect:

- Pages: `/`, `/login`, `/signup`, `/pricing`, `/auth/callback`, `/docs/*`
- Health: `GET /api/health`, `GET /api/health/check`, `GET /api/v1/health`
- Webhooks: `POST /api/billing/webhook`, `POST /api/webhooks/stripe`
- Self-authenticated: `/api/manifest/worker` (`x-worker-secret`), `/api/cron/*` (`Authorization: Bearer <CRON_SECRET>`)

All other pages and API routes require a Supabase session.

## Core Endpoints

### Health Check

#### GET /api/health
Check system health and service status.

```http
GET /api/health
```

**Response:**
```json
{
  "status": "healthy",
  "timestamp": "2025-01-07T12:00:00Z",
  "version": "1.0.0",
  "environment": "production",
  "services": {
    "database": true,
    "opencode_go": true,
    "vercel": true,
    "github": true,
    "stripe": true
  },
  "phases": ["phase-1", "phase-2", ..., "phase-18"]
}
```

#### GET /api/health/check
Comprehensive health check with detailed status.

```http
GET /api/health/check
```

**Response:**
```json
{
  "timestamp": "2025-01-07T12:00:00Z",
  "status": "ready",
  "checks": {
    "environment": { "name": "Environment Variables", "pass": true, ... },
    "database": { "name": "Database (Supabase)", "pass": true, ... },
    "llm": { "name": "LLM Providers", "pass": true, ... },
    "deployment": { "name": "Deployment & Export", "pass": true, ... },
    "integrations": { "name": "Integrations", "pass": true, ... }
  }
}
```

## Phase 1-2: Code Generation

### POST /api/generate
Generate code from natural language prompts or images.

**Request Body:**
```json
{
  "prompt": "Create a login form with email and password fields",
  "imageUrl": "https://example.com/screenshot.png",
  "stream": false,
  "multiFile": true,
  "mode": "web-app"
}
```

**Parameters:**
- `prompt` (string, optional): Natural language description
- `imageUrl` (string, optional): URL of screenshot for vision-to-code
- `stream` (boolean, default: false): Enable streaming response
- `multiFile` (boolean, default: false): Generate multi-file app
- `mode` (enum): `"web-component"` | `"web-app"` | `"mobile-app"` | `"vision"`

**Response:**
```json
{
  "files": {
    "app/page.tsx": "export default function Page() { ... }",
    "components/LoginForm.tsx": "..."
  },
  "description": "A login form component",
  "schema": null,
  "integrations": [],
  "id": "uuid",
  "timestamp": 1704600000000
}
```

**Streaming Response:**
```http
Content-Type: text/event-stream

data: {"type":"chunk","delta":"export"}
data: {"type":"chunk","delta":" default"}
data: {"type":"result","result":{...}}
```

## Phase 3: Database Persistence

### GET /api/projects
List all projects.

```http
GET /api/projects
```

**Response:**
```json
{
  "projects": [
    {
      "id": "uuid",
      "files": { "app/page.tsx": "..." },
      "description": "Project description",
      "createdAt": "2025-01-07T12:00:00Z",
      "status": { "phase": "complete", ... }
    }
  ]
}
```

### POST /api/projects
Create a new project.

**Request Body:**
```json
{
  "files": { "app/page.tsx": "..." },
  "description": "Project description",
  "schema": null,
  "integrations": []
}
```

### GET /api/projects/[id]
Get a specific project.

```http
GET /api/projects/uuid
```

### DELETE /api/projects/[id]
Delete a project.

```http
DELETE /api/projects/uuid
```

## Phase 4: Deployment & Export

### POST /api/deploy
Deploy to Vercel.

**Request Body:**
```json
{
  "projectId": "uuid",
  "files": { "app/page.tsx": "..." },
  "name": "my-app",
  "env": {}
}
```

**Response:**
```json
{
  "success": true,
  "deployment": {
    "id": "dpl_uuid",
    "url": "https://my-app.vercel.app",
    "status": "ready",
    "createdAt": "2025-01-07T12:00:00Z"
  }
}
```

### POST /api/github
Export to GitHub.

Requires an authenticated Supabase session.

**Request Body:**
```json
{
  "projectId": "uuid",
  "repoName": "my-app"
}
```

**Response (`202 Accepted`):**
```json
{
  "success": true,
  "queued": true,
  "jobId": "uuid",
  "statusUrl": "/api/github/status/uuid"
}
```

Poll `GET /api/github/status/[jobId]` for `status` (`queued`, `running`, `completed`, `failed`), `repoUrl`, and `error`.

### POST /api/swarm
Queue a long-running Agent Swarm build.

**Request Body:**
```json
{
  "prompt": "Build a dashboard app",
  "projectId": "uuid",
  "webhookUrl": "https://example.com/webhook"
}
```

**Response (`202 Accepted`):**
```json
{
  "success": true,
  "queued": true,
  "jobId": "uuid",
  "statusUrl": "/api/swarm/status/uuid"
}
```

Poll `GET /api/swarm/status/[jobId]` for `status` (`queued`, `running`, `completed`, `failed`), `files`, `tasks`, and `error`.

## Phase 5: Production Security

### POST /api/feedback
Submit feedback for learning.

**Request Body:**
```json
{
  "projectId": "uuid",
  "category": "accuracy",
  "rating": 5,
  "comment": "Excellent code quality"
}
```

### POST /api/debug
Debug a project issue.

**Request Body:**
```json
{
  "projectId": "uuid",
  "issue": "Button not responding",
  "context": "..."
}
```

### POST /api/self-improve
Trigger self-improvement cycle.

```http
POST /api/self-improve
```

## Phase 6: AI Company Builder

### POST /api/validate-idea
Validate a business idea.

**Request Body:**
```json
{
  "idea": "AI-powered task management app"
}
```

**Response:**
```json
{
  "idea": "AI-powered task management app",
  "score": 85,
  "verdict": "Promising",
  "marketSize": "large",
  "competitionLevel": "medium",
  "risks": ["Crowded market"],
  "suggestions": ["Focus on AI automation"]
}
```

### POST /api/build-company
Generate complete company plan.

**Request Body:**
```json
{
  "idea": "AI-powered task management app"
}
```

**Response:**
```json
{
  "validation": { ... },
  "plan": {
    "features": ["Task AI prioritization", ...],
    "stack": { "frontend": ["Next.js"], ... },
    "phases": [...]
  },
  "teamOutput": [...],
  "growth": { ... },
  "revenue": { ... }
}
```

### POST /api/growth
Generate growth strategy.

### POST /api/monetization
Generate monetization plan.

### GET /api/marketplace
Browse agent marketplace.

### POST /api/billing/checkout
Create Stripe checkout session.

## Phase 7: Autonomous Deployment

### POST /api/auto-deploy
Trigger autonomous deployment.

### POST /api/revenue-optimize
Optimize revenue.

### POST /api/schedule
Schedule automated tasks.

### POST /api/fullstack
Generate fullstack application.

## Phase 8: AI Development OS

### POST /api/sandbox
Execute code in E2B sandbox.

**Request Body:**
```json
{
  "code": "console.log('Hello')",
  "language": "javascript"
}
```

### POST /api/memory
Store memory data.

### POST /api/collab
Enable collaboration features.

## Phase 9: Enterprise Layer

### POST /api/vision
Process vision input.

**Request Body:**
```json
{
  "imageUrl": "https://example.com/screenshot.png",
  "prompt": "Describe this UI"
}
```

### POST /api/compliance
Run compliance checks.

### POST /api/sre
Execute SRE automation.

## Phase 10: Multi-Agent Economy

### POST /api/economy
Execute economy transaction.

**Request Body:**
```json
{
  "orgId": "uuid",
  "amount": 100,
  "type": "hiring",
  "description": "Hire Developer agent"
}
```

### GET /api/economy/balance
Get organization balance.

```http
GET /api/economy/balance?orgId=uuid
```

## Phase 11: Autonomous Growth Lab

### POST /api/hype
Generate hype marketing.

### GET /api/seo
Run SEO optimization.

## Phase 12: Governance & Edge Scale

### POST /api/governance
Governance action approval.

**Request Body:**
```json
{
  "actionId": "uuid",
  "status": "approved",
  "reason": "Meets criteria"
}
```

### GET /api/governance?actionId=uuid
Check action status.

## Phase 13: VC Layer

### POST /api/vc/propose
Get VC investment proposals.

**Request Body:**
```json
{
  "orgId": "uuid"
}
```

## Phase 14: Diplomacy & B2B

### POST /api/diplomat
Negotiate B2B deals.

## Phase 15: Hive Mind Loop

### POST /api/hive/contribute
Contribute to hive mind.

**Request Body:**
```json
{
  "type": "bug_fix",
  "problem": "...",
  "solution": { ... }
}
```

### GET /api/hive/patterns
Get learned patterns.

## Phase 16: M&A

### POST /api/ma/propose
Propose M&A deal.

### POST /api/ma/execute
Execute M&A deal.

## Phase 17: Legal & Corporate Suite

### POST /api/legal/generate
Generate legal documents.

## Phase 18: R&D

### GET /api/rd/scout
Scout new technologies.

### POST /api/rd/evaluate
Evaluate technology stack.

## Error Responses

All endpoints may return error responses:

```json
{
  "error": "Error message",
  "code": "ERROR_CODE",
  "details": { ... }
}
```

Common HTTP status codes:
- `400` - Bad Request (validation error)
- `401` - Unauthorized (authentication required)
- `403` - Forbidden (insufficient permissions)
- `404` - Not Found
- `429` - Too Many Requests (rate limited)
- `500` - Internal Server Error
- `503` - Service Unavailable (dependency down)

## Rate Limiting

- Unauthenticated: 10 requests/minute
- Authenticated: 100 requests/minute
- Enterprise: Unlimited

## Webhooks

### Stripe Webhook
```
POST /api/billing/webhook
```

Vercel cron jobs:
- `/api/cron/monitor` - Daily health check
- `/api/cron/self-improve` - Daily learning
- `/api/cron/revenue-optimize` - Weekly optimization
- `/api/cron/dao-maintenance` - Daily DAO maintenance
- `/api/cron/federation-sync` - Daily federation sync
- `/api/cron/pipeline-cleanup` - Stuck pipeline cleanup (GitHub Actions fallback)

All cron routes require `Authorization: Bearer <CRON_SECRET>`. Auth fails closed: if `CRON_SECRET` is not configured, the route returns `401 Unauthorized`.

## SDK Examples

### JavaScript/TypeScript

```typescript
// Generate code
const response = await fetch('/api/generate', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    prompt: 'Create a button component',
    multiFile: false
  })
});
const result = await response.json();

// Deploy to Vercel
const deployResponse = await fetch('/api/deploy', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    projectId: result.id,
    files: result.files
  })
});
const deployment = await deployResponse.json();
```

### Python

```python
import requests

# Generate code
response = requests.post('/api/generate', json={
    'prompt': 'Create a login form',
    'multiFile': True
})
result = response.json()

# Validate idea
validation = requests.post('/api/validate-idea', json={
    'idea': 'AI-powered analytics'
})
print(validation.json())
```

## Support

For API support:
- Documentation: /docs
- Status: /api/health
- Issues: GitHub Issues
- Email: support@example.com
