import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { getToken } from 'next-auth/jwt';
import { middleware } from '../../middleware';

vi.mock('next-auth/jwt', () => ({ getToken: vi.fn() }));

describe('internal authentication policy', () => {
  beforeEach(() => {
    vi.stubEnv('NEXTAUTH_SECRET', 'unit-test-secret');
    vi.stubEnv('ADMIN_EMAILS', 'owner@example.test');
    vi.mocked(getToken).mockResolvedValue(null);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('requires an authenticated session for internal pages', async () => {
    const result = await middleware(new NextRequest('https://example.test/'));
    expect(result.status).toBe(307);
    expect(new URL(result.headers.get('location')!).pathname).toBe('/auth/signin');
  });

  it('allows an approved session', async () => {
    vi.mocked(getToken).mockResolvedValue({email:'owner@example.test'});
    const result = await middleware(new NextRequest('https://example.test/'));
    expect(result.headers.get('x-middleware-next')).toBe('1');
  });

  it('denies a session if its email has been removed from the allowlist', async () => {
    vi.mocked(getToken).mockResolvedValue({email:'former@example.test'});
    const result = await middleware(new NextRequest('https://example.test/'));
    expect(result.status).toBe(307);
  });

  it('does not require a Hive session for project-scoped review or sign-in', async () => {
    for (const path of ['/review/example-test-token', '/auth/signin']) {
      const result = await middleware(new NextRequest('https://example.test' + path));
      expect(result.headers.get('x-middleware-next')).toBe('1');
    }
  });
});
