import * as vscode from 'vscode';
import {EXTENSION_ID} from '../core/constants';
import type {NovaAccount} from './NovaAccount';

/** The schemes Nova's Auth accepts a sign-in link back to (registered for client nova-ai-vscode). */
const LINK_SCHEMES = new Set(['vscode', 'vscode-insiders']);
const CALLBACK_PATH = '/auth/callback';
/** How long a browser sign-in may take before VS Code stops waiting. */
const BROWSER_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Brings the browser back to VS Code after signing in: Nova sends the person to
 * vscode://datalabrotterdam.nova-ai-vscode/auth/callback?code=…&state=…
 */
export class SignInLinks implements vscode.UriHandler {
    private waiting: ((query: string) => void) | null = null;

    public handleUri(uri: vscode.Uri): void {
        if (uri.path === CALLBACK_PATH) this.waiting?.(uri.query);
    }

    public next(cancel: vscode.CancellationToken): Promise<string> {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => finish(() => reject(new Error('Signing in took too long. Try again.'))), BROWSER_TIMEOUT_MS);
            const cancelled = cancel.onCancellationRequested(() => finish(() => reject(new vscode.CancellationError())));
            const finish = (settle: () => void) => {
                clearTimeout(timer);
                cancelled.dispose();
                this.waiting = null;
                settle();
            };
            this.waiting = (query) => finish(() => resolve(query));
        });
    }
}

/**
 * Signs in with the person's Nova account. In VS Code on the desktop the browser comes back with a
 * vscode:// link; where it cannot (VS Code in a browser, editors with their own scheme) the person
 * confirms a code on Nova's page instead. Resolves once the sign-in is stored; rejects with
 * vscode.CancellationError when the person stops waiting.
 */
export async function signInWithNova(account: NovaAccount, links: SignInLinks): Promise<void> {
    const linkBack = vscode.env.uiKind === vscode.UIKind.Desktop && LINK_SCHEMES.has(vscode.env.uriScheme);
    if (linkBack) {
        const redirectUri = `${vscode.env.uriScheme}://${EXTENSION_ID}${CALLBACK_PATH}`;
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'Sign in to Nova in your browser…',
            cancellable: true
        }, async (_progress, cancel) => {
            const query = links.next(cancel);
            await vscode.env.openExternal(vscode.Uri.parse(account.beginBrowserSignIn(redirectUri), true));
            await account.completeBrowserSignIn(await query);
        });
        return;
    }

    const device = await account.startDeviceSignIn();
    const page = device.verification_uri_complete ?? device.verification_uri;
    await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: `Sign in to Nova: confirm the code ${device.user_code} on ${device.verification_uri}`,
        cancellable: true
    }, async (_progress, cancel) => {
        await vscode.env.openExternal(vscode.Uri.parse(page, true));
        try {
            await account.finishDeviceSignIn(device, () => cancel.isCancellationRequested);
        } catch (error) {
            if (cancel.isCancellationRequested) throw new vscode.CancellationError();
            throw error;
        }
    });
}
