// src/__tests__/unit/github-sanitize.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { sanitizeGitHubError } from '@/lib/github';

const ENV_KEYS = ['GITHUB_TOKEN', 'GITHUB_ACCESS_TOKEN', 'GH_TOKEN'] as const;
const originalEnv: Record<string, string | undefined> = {};

describe('sanitizeGitHubError', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      originalEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  it('redacts an exact token value from the environment', () => {
    process.env.GITHUB_TOKEN = 'ghp_environmentSecretValue1234567890';
    const message = 'Request failed with token ghp_environmentSecretValue1234567890';

    const clean = sanitizeGitHubError(message);

    expect(clean).not.toContain('ghp_environmentSecretValue1234567890');
    expect(clean).toContain('[REDACTED]');
  });

  it('redacts GitHub token formats without knowing the environment value', () => {
    const message =
      'Bad credentials: ghp_abcdefghijklmnopqrstuvwxyz0123456789 and github_pat_11ABCDEFG_abcdefghijklmnopqrstuvwxyz';

    const clean = sanitizeGitHubError(message);

    expect(clean).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(clean).not.toContain('github_pat_11ABCDEFG_abcdefghijklmnopqrstuvwxyz');
  });

  it('redacts Bearer tokens and env assignments', () => {
    const message = 'Auth failed: Bearer super-secret-token-12345 GITHUB_TOKEN=plain-secret-value';

    const clean = sanitizeGitHubError(message);

    expect(clean).not.toContain('super-secret-token-12345');
    expect(clean).not.toContain('plain-secret-value');
    expect(clean).toContain('Bearer [REDACTED]');
    expect(clean).toContain('[REDACTED_ENV]');
  });

  it('removes env variable names from error text', () => {
    const message = 'Missing GITHUB_TOKEN and GITHUB_ACCESS_TOKEN';

    const clean = sanitizeGitHubError(message);

    expect(clean).not.toContain('GITHUB_TOKEN');
    expect(clean).not.toContain('GITHUB_ACCESS_TOKEN');
    expect(clean).toContain('[ENV_VAR]');
  });

  it('leaves a safe error message unchanged', () => {
    const message = 'Repository "my-app" already exists';

    expect(sanitizeGitHubError(message)).toBe(message);
  });
});
