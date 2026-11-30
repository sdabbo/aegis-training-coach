import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request, Response } from 'express';

// The real check verifies Google-signed tokens; here the token's payload is supplied directly
vi.mock('jose', () => ({
  createRemoteJWKSet: () => ({}),
  jwtVerify: vi.fn(async (token: string) => {
    if (token === 'bad') throw new Error('invalid signature');
    return { payload: JSON.parse(token) };
  }),
}));

const GUEST = 'guest-12345678-1234-1234-1234-123456789abc';

async function loadAuth(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return import('./auth.js');
}

function call(requireUser: (req: Request, res: Response, next: () => void) => unknown, headers: Record<string, string>) {
  const result: { status?: number; body?: any; userId?: string; next: boolean } = { next: false };
  const req = { get: (name: string) => headers[name.toLowerCase()] } as unknown as Request;
  const res = {
    locals: {} as Record<string, string>,
    status(code: number) {
      result.status = code;
      return this;
    },
    json(body: unknown) {
      result.body = body;
      return this;
    },
  } as unknown as Response;
  return Promise.resolve(
    requireUser(req, res, () => {
      result.next = true;
    })
  ).then(() => ({ ...result, userId: res.locals.userId }));
}

const bearer = (payload: object) => ({ authorization: `Bearer ${JSON.stringify(payload)}` });

describe('requireUser', () => {
  const saved = { ...process.env };
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    process.env = { ...saved };
  });

  it('accepts any signed-in account when no allow-list is set', async () => {
    const { requireUser } = await loadAuth({ ALLOWED_EMAILS: undefined });
    const result = await call(requireUser, bearer({ sub: 'uid-1', email: 'a@example.com', email_verified: true }));
    expect(result).toMatchObject({ next: true, userId: 'uid-1' });
  });

  it('only lets allow-listed, verified emails in', async () => {
    const { requireUser } = await loadAuth({ ALLOWED_EMAILS: 'Me@Example.com, other@example.com' });
    const allowed = await call(requireUser, bearer({ sub: 'uid-1', email: 'me@example.com', email_verified: true }));
    const stranger = await call(requireUser, bearer({ sub: 'uid-2', email: 'x@example.com', email_verified: true }));
    const unverified = await call(requireUser, bearer({ sub: 'uid-3', email: 'me@example.com', email_verified: false }));
    expect(allowed).toMatchObject({ next: true, userId: 'uid-1' });
    expect(stranger).toMatchObject({ next: false, status: 403, body: { code: 'not_allowed' } });
    expect(unverified).toMatchObject({ next: false, status: 403 });
  });

  it('rejects tokens that fail verification', async () => {
    const { requireUser } = await loadAuth({ ALLOWED_EMAILS: undefined });
    expect(await call(requireUser, { authorization: 'Bearer bad' })).toMatchObject({ next: false, status: 401 });
  });

  it('allows guests outside production and blocks them in production by default', async () => {
    const dev = await loadAuth({ NODE_ENV: 'development', ALLOW_GUESTS: undefined });
    expect(await call(dev.requireUser, { 'x-guest-id': GUEST })).toMatchObject({ next: true, userId: GUEST });

    const prod = await loadAuth({ NODE_ENV: 'production', ALLOW_GUESTS: undefined });
    expect(await call(prod.requireUser, { 'x-guest-id': GUEST })).toMatchObject({ status: 403, body: { code: 'guests_disabled' } });

    const prodWithGuests = await loadAuth({ NODE_ENV: 'production', ALLOW_GUESTS: 'true' });
    expect(await call(prodWithGuests.requireUser, { 'x-guest-id': GUEST })).toMatchObject({ next: true });
  });

  it('rejects requests without an identity or with a malformed guest id', async () => {
    const { requireUser } = await loadAuth({ NODE_ENV: 'development' });
    expect(await call(requireUser, {})).toMatchObject({ status: 401 });
    expect(await call(requireUser, { 'x-guest-id': 'guest' })).toMatchObject({ status: 401 });
  });
});
