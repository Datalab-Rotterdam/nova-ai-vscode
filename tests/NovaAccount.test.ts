import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeMemento, FakeSecrets } from './helpers';
import { NovaAccount, SignInEndedError } from '../src/services/NovaAccount';
import { SessionService } from '../src/services/SessionService';
import { Diagnostics } from '../src/core/diagnostics';

const { mockNovaAI } = vi.hoisted(() => ({ mockNovaAI: vi.fn() }));
vi.mock('@datalabrotterdam/nova-sdk', () => ({ NovaAI: mockNovaAI }));

const jwt = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

/** A fake Nova Auth: codes, device codes, rotating refresh tokens that end the grant when reused. */
function fakeAuth() {
  const auth = {
    requests: [] as { path: string; params: URLSearchParams }[],
    issued: 0,
    lifetime: 300,
    live: new Set<string>(),
    pendingPolls: 1,
    deny: false,
    ended: false,
    async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
      const url = new URL(String(input));
      const params = new URLSearchParams(String(init?.body ?? ''));
      auth.requests.push({ path: url.pathname, params });
      if (url.pathname === '/oauth/revoke') return new Response(null, { status: 200 });
      if (url.pathname === '/oauth/device_authorization')
        return Response.json({
          device_code: 'device-1', user_code: 'ABCD-EFGH', expires_in: 600, interval: 5,
          verification_uri: 'https://platform.test/auth/device',
          verification_uri_complete: 'https://platform.test/auth/device?user_code=ABCD-EFGH'
        });
      const grant = params.get('grant_type');
      if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
        if (auth.deny) return Response.json({ error: 'access_denied' }, { status: 403 });
        if (auth.pendingPolls-- > 0) return Response.json({ error: 'authorization_pending' }, { status: 400 });
      } else if (grant === 'refresh_token') {
        const presented = params.get('refresh_token')!;
        // Like Nova's Auth: a refresh token works once; using it twice ends the sign-in.
        if (auth.ended || !auth.live.delete(presented)) {
          auth.ended = true;
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
      } else if (grant === 'authorization_code') {
        if (params.get('code') !== 'code-1' || !params.get('code_verifier')) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      auth.issued += 1;
      const refresh = `refresh-${auth.issued}`;
      auth.live.add(refresh);
      return Response.json({
        access_token: jwt({ organization_id: 'org-1', aud: 'nova-vscode', n: auth.issued }),
        refresh_token: refresh,
        expires_in: auth.lifetime,
        ...(grant === 'refresh_token' ? {} : { id_token: jwt({ email: 'person@example.test', organization_id: 'org-1' }) })
      });
    }
  };
  return auth;
}

describe('NovaAccount', () => {
  let auth: ReturnType<typeof fakeAuth>;
  let secrets: FakeSecrets;
  let lockDir: string;
  const window = () => new NovaAccount({ secrets, lockDir, fetch: (input, init) => auth.fetch(input, init), sleep: async () => {} });

  beforeEach(() => {
    process.env.NOVA_AUTH_URL = 'https://auth.test/';
    auth = fakeAuth();
    secrets = new FakeSecrets();
    lockDir = mkdtempSync(join(tmpdir(), 'nova-vscode-test-'));
    mockNovaAI.mockReset();
  });

  afterEach(() => {
    delete process.env.NOVA_AUTH_URL;
  });

  it('signs in in the browser with PKCE for the nova-vscode service, and says who signed in', async () => {
    const account = window();
    const redirect = 'vscode://datalabrotterdam.nova-ai-vscode/auth/callback';
    const page = new URL(account.beginBrowserSignIn(redirect));
    expect(page.origin + page.pathname).toBe('https://auth.test/oauth/authorize');
    expect(page.searchParams.get('client_id')).toBe('nova-ai-vscode');
    expect(page.searchParams.get('audience')).toBe('nova-vscode');
    expect(page.searchParams.get('redirect_uri')).toBe(redirect);
    expect(page.searchParams.get('code_challenge_method')).toBe('S256');
    expect(page.searchParams.get('scope')).toContain('offline_access');

    // A link with another state is not this sign-in.
    await expect(account.completeBrowserSignIn('code=code-1&state=other')).rejects.toThrow(/not the one/);

    const again = new URL(account.beginBrowserSignIn(redirect));
    const stored = await account.completeBrowserSignIn(`code=code-1&state=${again.searchParams.get('state')}`);
    expect(stored).toMatchObject({ email: 'person@example.test', organization_id: 'org-1', refresh_token: 'refresh-1' });
    const exchange = auth.requests.at(-1)!;
    expect(exchange.params.get('redirect_uri')).toBe(redirect);
  });

  it('a refused browser sign-in says so in words', async () => {
    const account = window();
    const page = new URL(account.beginBrowserSignIn('vscode://x/auth/callback'));
    await expect(
      account.completeBrowserSignIn(`error=access_denied&error_description=Service+is+not+enabled+for+this+organization&state=${page.searchParams.get('state')}`)
    ).rejects.toThrow('Service is not enabled for this organization');
    expect(await account.read()).toBeUndefined();
  });

  it('signs in with a code where no link can come back', async () => {
    const account = window();
    const device = await account.startDeviceSignIn();
    expect(device.user_code).toBe('ABCD-EFGH');
    expect(auth.requests[0]!.params.get('audience')).toBe('nova-vscode');
    const stored = await account.finishDeviceSignIn(device);
    expect(stored.email).toBe('person@example.test');
  });

  it('an organization that does not allow VS Code refuses the code sign-in', async () => {
    auth.deny = true;
    const account = window();
    await expect(account.finishDeviceSignIn(await account.startDeviceSignIn())).rejects.toThrow(/does not let you use Nova AI in VS Code/);
  });

  it('two windows renewing at once use the refresh token once, and share the new token', async () => {
    auth.lifetime = 10; // inside the early-renewal margin
    const first = window();
    await first.finishDeviceSignIn(await first.startDeviceSignIn());
    auth.lifetime = 300;
    auth.requests.length = 0;

    const second = window();
    const tokens = await Promise.all([first.accessToken(), second.accessToken(), first.accessToken(), second.accessToken()]);
    expect(auth.requests.filter((r) => r.params.get('grant_type') === 'refresh_token')).toHaveLength(1);
    expect(new Set(tokens).size).toBe(1);
    expect(auth.ended).toBe(false);
    expect((await first.read())?.email).toBe('person@example.test');
  });

  it('an ended sign-in is forgotten', async () => {
    const account = window();
    await account.finishDeviceSignIn(await account.startDeviceSignIn());
    auth.ended = true;
    await expect(account.accessToken({ rejected: (await account.read())!.access_token })).rejects.toBeInstanceOf(SignInEndedError);
    expect(await account.read()).toBeUndefined();
  });

  it('the SDK fetch sends the current token and renews once after a 401', async () => {
    const account = window();
    await account.finishDeviceSignIn(await account.startDeviceSignIn());
    const first = (await account.read())!.access_token!;
    const seen: string[] = [];
    const gateway = auth.fetch;
    auth.fetch = async (input, init) => {
      if (!String(input).startsWith('https://gateway.test')) return gateway(input, init);
      const token = new Headers(init?.headers).get('authorization')!.replace(/^Bearer /, '');
      seen.push(token);
      return new Response('{}', { status: token === first ? 401 : 200 });
    };
    const response = await account.fetch('https://gateway.test/v1/models');
    expect(response.status).toBe(200);
    expect(seen[0]).toBe(first);
    expect(seen[1]).not.toBe(first);
  });

  it('the session uses the account over a key, replaces the key, and sign-out revokes', async () => {
    mockNovaAI.mockImplementation(() => ({
      baseUrl: 'https://gateway.test/v1',
      providers: { list: vi.fn().mockResolvedValue({ data: [{ name: 'Nova Runtime' }] }) },
      models: { list: vi.fn().mockResolvedValue({ data: [{ id: 'nova-pro' }] }) }
    }));
    const globalState = new FakeMemento();
    const account = window();
    const session = new SessionService({ secrets, globalState }, new Diagnostics(), account);
    await secrets.store('nova.apiKey', 'old-key');

    await account.finishDeviceSignIn(await account.startDeviceSignIn());
    const snapshot = await session.completeNovaSignIn();
    expect(snapshot).toMatchObject({ hasApiKey: true, signInMethod: 'nova', connectionHealth: 'connected', novaAccount: { email: 'person@example.test' } });
    expect(await session.getApiKey()).toBeUndefined();
    expect(mockNovaAI).toHaveBeenLastCalledWith({ apiKey: 'nova-account', fetch: account.fetch });

    await session.signOut();
    expect(await account.read()).toBeUndefined();
    expect(auth.requests.at(-1)).toMatchObject({ path: '/oauth/revoke' });
    expect(auth.requests.at(-1)!.params.get('token')).toBe('refresh-1');
    expect((await session.getSnapshot()).hasApiKey).toBe(false);
  });
});
