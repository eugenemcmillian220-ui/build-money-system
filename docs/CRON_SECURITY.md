# DA-075: Cron Endpoint Security

All `/api/cron/*` routes must verify the `Authorization: Bearer <CRON_SECRET>` header.
Auth must fail closed: if `CRON_SECRET` is not configured, every request is rejected.

Use the shared helper in `src/lib/cron-auth.ts`. It fails closed when `CRON_SECRET`
is unset and compares the header in constant time:

```typescript
import { isAuthorizedCron } from "@/lib/cron-auth";

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) {
    return new Response("Unauthorized", { status: 401 });
  }
  // ... cron logic
}
```

Do not use a naive comparison such as
`authHeader !== \`Bearer ${process.env.CRON_SECRET}\``.
That pattern can fail open when `CRON_SECRET` is missing, and it is not timing-safe.

## Covered routes

- `/api/cron/monitor`
- `/api/cron/self-improve`
- `/api/cron/revenue-optimize`
- `/api/cron/dao-maintenance`
- `/api/cron/federation-sync`
- `/api/cron/pipeline-cleanup`

`src/middleware.ts` lets `/api/cron/*` bypass the user-session redirect because each
route checks `CRON_SECRET` itself. Without that bypass, unauthenticated scheduler
requests would be redirected to `/login` instead of receiving `401`.

Vercel Cron sends the `Authorization` header automatically when `CRON_SECRET` is set
in the project environment. External schedulers, such as the GitHub Actions workflow
for `pipeline-cleanup`, must send `Authorization: Bearer $CRON_SECRET` explicitly.

## Configuration

Set `CRON_SECRET` in Vercel environment variables (and in the matching GitHub Actions
repository secret for the cleanup workflow). If it is missing, cron routes return
`401 Unauthorized`; they do not run without auth.
