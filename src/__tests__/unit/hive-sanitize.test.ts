// src/__tests__/unit/hive-sanitize.test.ts
import { describe, it, expect, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase/db', () => ({ supabaseAdmin: null }));
vi.mock('@/lib/llm', () => ({
  callLLM: vi.fn(),
  cleanJson: vi.fn(),
  generateEmbedding: vi.fn(),
}));

import { sanitizeKnowledgePattern } from '@/lib/hive-mind';

describe('sanitizeKnowledgePattern', () => {
  it('strips sensitive keys from nested solution objects', () => {
    const clean = sanitizeKnowledgePattern({
      type: 'bug_fix',
      problem: 'Login failed',
      tags: ['nextjs'],
      solution: {
        delta: 'Use the session cookie',
        password: 'hunter2',
        apiKey: 'sk-live-secret',
        access_token: 'tok-123',
        authorization: 'Bearer abc',
        cookie: 'sid=abc',
        credentials: { username: 'u', password: 'p' },
        private_key: '-----BEGIN KEY-----',
        session_id: 'sess-1',
        env: { DATABASE_URL: 'postgres://u:p@host/db' },
        environment: { API_KEY: 'secret' },
        envVars: { STRIPE_SECRET_KEY: 'sk_test_123' },
        variables: { SECRET: 'x' },
        dotenv: 'SECRET=x',
      },
    });

    expect(clean.solution).toEqual({ delta: 'Use the session cookie' });
    const serialized = JSON.stringify(clean);
    for (const secret of [
      'hunter2',
      'sk-live-secret',
      'tok-123',
      'Bearer abc',
      'sid=abc',
      '-----BEGIN KEY-----',
      'sess-1',
      'postgres://u:p@host/db',
      'sk_test_123',
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('redacts tokens, credentials, connection strings, and env assignments in strings', () => {
    const clean = sanitizeKnowledgePattern({
      type: 'architecture',
      problem: 'Contact dev@example.com with key ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      tags: ['github_pat_11ABCDEFG_abcdefghijklmnopqrstuvwxyz'],
      solution: {
        delta: [
          'Authorization: Bearer eyJhbGciOi.payload.sig',
          'stripe sk-live-1234567890abcdef',
          'google AIzaSyA1234567890abcdefghij',
          'aws AKIAIOSFODNN7EXAMPLE',
          'postgres://user:pass@db.host/app',
          'DATABASE_URL=postgres://user:pass@db.host/app',
        ].join('\n'),
      },
    });

    const serialized = JSON.stringify(clean);
    for (const secret of [
      'dev@example.com',
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'github_pat_11ABCDEFG_abcdefghijklmnopqrstuvwxyz',
      'eyJhbGciOi.payload.sig',
      'sk-live-1234567890abcdef',
      'AIzaSyA1234567890abcdefghij',
      'AKIAIOSFODNN7EXAMPLE',
      'postgres://user:pass@db.host/app',
      'user:pass@db.host',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain('[EMAIL]');
    expect(serialized).toContain('[REDACTED_URL]');
    expect(serialized).toContain('[REDACTED_ENV]');
  });

  it('handles arrays and keeps safe data', () => {
    const clean = sanitizeKnowledgePattern({
      type: 'ui_pattern',
      problem: 'Form reset bug',
      tags: ['react', 'forms'],
      solution: {
        steps: [
          { name: 'reset', token: 'secret-token-value' },
          { name: 'validate', value: 'keep me' },
        ],
      },
    });

    expect(clean.problem).toBe('Form reset bug');
    expect(clean.tags).toEqual(['react', 'forms']);
    expect(clean.solution).toEqual({
      steps: [{ name: 'reset' }, { name: 'validate', value: 'keep me' }],
    });
  });

  it('does not mutate the input pattern', () => {
    const input = {
      type: 'bug_fix' as const,
      problem: 'Use ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      tags: ['tag'],
      solution: { apiKey: 'secret', delta: 'keep' },
    };
    const before = JSON.stringify(input);

    sanitizeKnowledgePattern(input);

    expect(JSON.stringify(input)).toBe(before);
  });
});
