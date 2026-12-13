import {createHash, randomBytes} from 'node:crypto';
import {mkdirSync, rmdirSync, statSync} from 'node:fs';
import {join} from 'node:path';

/**
 * Signing in with a Nova account (OAuth, client nova-ai-vscode, audience nova-vscode): no API key.
 * The person's organization decides whether VS Code may be used and with which models.
 *
 * Only the refresh token and the current access token are kept, in VS Code's secret storage,
 * which every window shares. Nova's Auth rotates the refresh token on every use and ends the
 * whole sign-in when one is used twice, so windows renew one at a time, under a lock directory
 * in the extension's global storage, and take a token another window just renewed.
 */

export const PRODUCTION_AUTH_URL = 'https://auth.nova.datalabrotterdam.nl';
export const CLIENT_ID = 'nova-ai-vscode';
export const AUDIENCE = 'nova-vscode';
export const SCOPES = ['openid', 'profile', 'email', 'offline_access', 'llm:call', 'models:read', 'embeddings:create'];
export const SECRET_NOVA_ACCOUNT = 'nova.account';

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
/** Renew this long before the access token expires, so a request never carries a dying one. */
const EARLY_RENEWAL_MS = 30_000;
/** A lock older than this was left by a window that went away mid-renewal. */
const STALE_LOCK_MS = 30_000;

export function authUrl(): string {
    return (process.env.NOVA_AUTH_URL || PRODUCTION_AUTH_URL).replace(/\/+$/, '');
}

export interface StoredAccount {
    refresh_token: string;
    access_token?: string;
    /** Milliseconds since the epoch. */
    expires_at?: number;
    email?: string;
    name?: string;
    organization_id?: string;
}

export interface DeviceSignIn {
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete?: string;
    expires_in: number;
    interval: number;
}

/** The sign-in ended at Nova (signed out elsewhere, removed, VS Code switched off): only a new sign-in helps. */
export class SignInEndedError extends Error {
    public constructor(public readonly code: string, message?: string) {
        super(message || 'Your Nova sign-in has ended. Sign in again to continue.');
        this.name = 'SignInEndedError';
    }
}

type Secrets = {
    get(key: string): Thenable<string | undefined>;
    store(key: string, value: string): Thenable<void>;
    delete(key: string): Thenable<void>;
};

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface NovaAccountOptions {
    secrets: Secrets;
    /** A folder every window of this extension shares: the extension's global storage. */
    lockDir: string;
    fetch?: Fetch;
    sleep?: (ms: number) => Promise<void>;
}

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

/** A token's claims: who signed in (the ID token) and for which organization. Not verified; Gateway does that. */
export function tokenClaims(token: string): Pick<StoredAccount, 'email' | 'name' | 'organization_id'> {
    try {
        const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
        const name = text(claims.name) ?? text(claims.preferred_username);
        return {
            ...(text(claims.email) ? {email: text(claims.email)} : {}),
            ...(name ? {name} : {}),
            ...(text(claims.organization_id) ? {organization_id: text(claims.organization_id)} : {})
        };
    } catch {
        return {};
    }
}

const base64url = (bytes: Buffer) => bytes.toString('base64url');

export class NovaAccount {
    private readonly fetchImpl: Fetch;
    private readonly sleep: (ms: number) => Promise<void>;
    private renewing: Promise<string> | null = null;
    private pending: {state: string; verifier: string; redirectUri: string} | null = null;

    public constructor(private readonly options: NovaAccountOptions) {
        this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
        this.sleep = options.sleep ?? ((ms) => new Promise((wake) => setTimeout(wake, ms)));
    }

    public async read(): Promise<StoredAccount | undefined> {
        const raw = await this.options.secrets.get(SECRET_NOVA_ACCOUNT);
        if (!raw) return undefined;
        try {
            const account = JSON.parse(raw) as StoredAccount;
            return typeof account.refresh_token === 'string' ? account : undefined;
        } catch {
            return undefined;
        }
    }

    private async write(account: StoredAccount): Promise<void> {
        await this.options.secrets.store(SECRET_NOVA_ACCOUNT, JSON.stringify(account));
    }

    public async forget(): Promise<void> {
        await this.options.secrets.delete(SECRET_NOVA_ACCOUNT);
    }

    private async post(path: string, params: Record<string, string>): Promise<{status: number; body: Record<string, unknown>}> {
        const response = await this.fetchImpl(`${authUrl()}${path}`, {
            method: 'POST',
            headers: {'content-type': 'application/x-www-form-urlencoded', accept: 'application/json'},
            body: new URLSearchParams({client_id: CLIENT_ID, ...params}).toString()
        });
        const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        return {status: response.status, body};
    }

    private async store(body: Record<string, unknown>, previous?: StoredAccount): Promise<StoredAccount> {
        if (typeof body.access_token !== 'string' || typeof body.refresh_token !== 'string')
            throw new Error("Nova's sign-in returned no refresh token.");
        const lifetime = typeof body.expires_in === 'number' ? body.expires_in : 300;
        const account: StoredAccount = {
            ...previous,
            ...tokenClaims(body.access_token),
            ...(typeof body.id_token === 'string' ? tokenClaims(body.id_token) : {}),
            refresh_token: body.refresh_token,
            access_token: body.access_token,
            expires_at: Date.now() + lifetime * 1000
        };
        await this.write(account);
        return account;
    }

    // Signing in in the browser, back through a vscode:// link.

    /** The address of Nova's sign-in page; the browser comes back to redirectUri. */
    public beginBrowserSignIn(redirectUri: string): string {
        const verifier = base64url(randomBytes(32));
        const state = base64url(randomBytes(16));
        this.pending = {state, verifier, redirectUri};
        const url = new URL(`${authUrl()}/oauth/authorize`);
        url.search = new URLSearchParams({
            response_type: 'code',
            client_id: CLIENT_ID,
            redirect_uri: redirectUri,
            scope: SCOPES.join(' '),
            audience: AUDIENCE,
            state,
            code_challenge: base64url(createHash('sha256').update(verifier).digest()),
            code_challenge_method: 'S256'
        }).toString();
        return url.toString();
    }

    /** Finishes a browser sign-in from the link Nova sent back. */
    public async completeBrowserSignIn(query: string): Promise<StoredAccount> {
        const params = new URLSearchParams(query);
        const pending = this.pending;
        if (!pending || params.get('state') !== pending.state)
            throw new Error('This sign-in link is not the one VS Code is waiting for. Start signing in again.');
        this.pending = null;
        const error = params.get('error');
        if (error) throw new SignInEndedError(error, refusal(error, params.get('error_description')));
        const code = params.get('code');
        if (!code) throw new Error('Nova sent no sign-in code back. Start signing in again.');
        const {status, body} = await this.post('/oauth/token', {
            grant_type: 'authorization_code',
            code,
            redirect_uri: pending.redirectUri,
            code_verifier: pending.verifier
        });
        if (status !== 200) throw new SignInEndedError(text(body.error) ?? `http_${status}`, refusal(text(body.error), text(body.error_description)));
        return this.store(body);
    }

    // Signing in with a code, where no vscode:// link can come back (VS Code in a browser, other editors).

    public async startDeviceSignIn(): Promise<DeviceSignIn> {
        const {status, body} = await this.post('/oauth/device_authorization', {scope: SCOPES.join(' '), audience: AUDIENCE});
        if (status !== 200 || typeof body.device_code !== 'string' || typeof body.user_code !== 'string' || typeof body.verification_uri !== 'string')
            throw new Error(`Nova could not start signing in: ${text(body.error_description) ?? text(body.error) ?? `HTTP ${status}`}`);
        return {
            device_code: body.device_code,
            user_code: body.user_code,
            verification_uri: body.verification_uri,
            ...(text(body.verification_uri_complete) ? {verification_uri_complete: text(body.verification_uri_complete)} : {}),
            expires_in: typeof body.expires_in === 'number' ? body.expires_in : 600,
            interval: typeof body.interval === 'number' ? body.interval : 5
        };
    }

    public async finishDeviceSignIn(device: DeviceSignIn, cancelled: () => boolean = () => false): Promise<StoredAccount> {
        let interval = device.interval * 1000;
        const deadline = Date.now() + device.expires_in * 1000;
        while (Date.now() < deadline) {
            await this.sleep(interval);
            if (cancelled()) throw new SignInEndedError('cancelled', 'Signing in was cancelled.');
            const {status, body} = await this.post('/oauth/token', {grant_type: DEVICE_GRANT, device_code: device.device_code});
            if (status === 200) return this.store(body);
            const error = text(body.error);
            if (error === 'authorization_pending') continue;
            if (error === 'slow_down') {
                interval += 5000;
                continue;
            }
            if (error === 'access_denied') throw new SignInEndedError(error, refusal(error));
            if (error === 'expired_token') break;
            throw new Error(`Nova did not sign you in: ${text(body.error_description) ?? error ?? `HTTP ${status}`}`);
        }
        throw new SignInEndedError('expired_token', 'The sign-in code expired. Start signing in again.');
    }

    // Using the sign-in.

    /**
     * A current access token. `rejected` is one Gateway just refused: renew even if it looks current.
     * One renewal per window at a time, and one across windows (the lock).
     */
    public async accessToken(options: {rejected?: string} = {}): Promise<string> {
        const current = await this.read();
        if (!current) throw new SignInEndedError('signed_out', 'Sign in to Nova to continue.');
        if (fresh(current, options.rejected)) return current.access_token!;
        this.renewing ??= this.renew(options.rejected).finally(() => {
            this.renewing = null;
        });
        return this.renewing;
    }

    private async renew(rejected?: string): Promise<string> {
        return this.withLock(async () => {
            // Another window may have renewed while this one waited for the lock.
            const latest = await this.read();
            if (!latest) throw new SignInEndedError('signed_out', 'Sign in to Nova to continue.');
            if (fresh(latest, rejected)) return latest.access_token!;
            const {status, body} = await this.post('/oauth/token', {grant_type: 'refresh_token', refresh_token: latest.refresh_token});
            if (status !== 200) {
                const error = text(body.error) ?? `http_${status}`;
                if (error === 'invalid_grant' || error === 'access_denied' || error === 'invalid_client') {
                    await this.forget();
                    throw new SignInEndedError(error);
                }
                throw new Error(`Nova could not renew your sign-in: ${text(body.error_description) ?? error}`);
            }
            return (await this.store(body, latest)).access_token!;
        });
    }

    private async withLock<T>(work: () => Promise<T>): Promise<T> {
        mkdirSync(this.options.lockDir, {recursive: true});
        const lock = join(this.options.lockDir, 'nova-renewal.lock');
        const giveUpAt = Date.now() + STALE_LOCK_MS + 5_000;
        for (;;) {
            try {
                mkdirSync(lock);
                break;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                try {
                    if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) rmdirSync(lock);
                } catch {
                    // Released meanwhile.
                }
                if (Date.now() > giveUpAt) throw new Error('Another VS Code window is still renewing the Nova sign-in.');
                await new Promise((wake) => setTimeout(wake, 100));
            }
        }
        try {
            return await work();
        } finally {
            try {
                rmdirSync(lock);
            } catch {
                // Taken over as stale.
            }
        }
    }

    /** A fetch for the Nova SDK: a current token on every request, renewed once after a 401. */
    public fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const send = (token: string) => {
            const headers = new Headers(init?.headers);
            headers.set('authorization', `Bearer ${token}`);
            return this.fetchImpl(input, {...init, headers});
        };
        const token = await this.accessToken();
        const response = await send(token);
        if (response.status !== 401) return response;
        return send(await this.accessToken({rejected: token}));
    };

    /** Ends the sign-in at Nova and here. Signing out never waits long on the network. */
    public async signOut(): Promise<void> {
        const account = await this.read();
        await this.forget();
        if (!account) return;
        await this.fetchImpl(`${authUrl()}/oauth/revoke`, {
            method: 'POST',
            headers: {'content-type': 'application/x-www-form-urlencoded'},
            body: new URLSearchParams({client_id: CLIENT_ID, token: account.refresh_token, token_type_hint: 'refresh_token'}).toString(),
            signal: AbortSignal.timeout(5_000)
        }).catch(() => undefined);
    }
}

function fresh(account: StoredAccount, rejected?: string): boolean {
    return Boolean(
        account.access_token &&
        account.access_token !== rejected &&
        (account.expires_at ?? 0) - EARLY_RENEWAL_MS > Date.now()
    );
}

function refusal(error?: string, description?: string | null): string {
    if (error === 'access_denied')
        return description && !/request was denied|user denied/i.test(description)
            ? description
            : 'Signing in was cancelled, or your organization does not let you use Nova AI in VS Code.';
    return description || 'Nova did not sign you in. Try again.';
}
