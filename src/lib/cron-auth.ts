import { timingSafeEqual } from "crypto";

/**
 * Verify a cron request carries the correct `Authorization: Bearer <CRON_SECRET>`.
 * Fails closed: returns false when CRON_SECRET is not configured.
 */
export function isAuthorizedCron(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;

  const header = request.headers.get("authorization");
  if (!header) return false;

  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(header);
  if (expected.length !== actual.length) return false;

  return timingSafeEqual(expected, actual);
}
