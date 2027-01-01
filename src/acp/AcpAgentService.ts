import { spawn, type ChildProcess } from 'node:child_process';
import * as acp from '@agentclientprotocol/sdk';
import * as vscode from 'vscode';
import { Diagnostics } from '../core/diagnostics';
import type { SessionService } from '../services/SessionService';

/**
 * The ACP engine (migration phase B): the Nova agent runs in its own process,
 * the extension speaks the Agent Client Protocol to it over stdio. A hung turn
 * or a crash cannot block the extension host, and the agent owns the loop,
 * tools, permissions, sessions, memory and MCP.
 *
 * Credentials stay in VS Code secret storage and reach the agent as
 * `NOVA_API_KEY`; sessions land in the same `~/.nova-ai` home the terminal UI
 * uses, so history is shared.
 */

const PROTOCOL_VERSION = acp.PROTOCOL_VERSION;

export interface AcpAgentEvents {
    message(text: string): void;
    thought(text: string): void;
    toolCall(call: acp.ToolCallUpdate): void;
    plan(entries: acp.PlanEntry[]): void;
}

export interface AcpTurnOptions {
    events: AcpAgentEvents;
    /** Called when the agent asks the user to allow a tool call. */
    permission(options: acp.RequestPermissionRequest): Promise<acp.RequestPermissionOutcome & { outcome: 'selected' | 'cancelled' }>;
    /** File reads and writes the agent delegates to open editor buffers. */
    readTextFile?(path: string, line?: number, limit?: number): Promise<string>;
    writeTextFile?(path: string, content: string): Promise<void>;
}

/** Active one-agent-per-window service: lifecycle, connection, sessions. */
export class AcpAgentService implements vscode.Disposable {
    private child?: ChildProcess;
    private app?: acp.ClientApp;
    private connection?: acp.ClientConnection;
    private starting?: Promise<void>;

    public constructor(
        private readonly sessionService: Pick<SessionService, 'getApiKey'>,
        private readonly diagnostics: Diagnostics
    ) {
    }

    public static engineEnabled(): boolean {
        return vscode.workspace.getConfiguration('nova').get<string>('agent.engine', 'builtin') === 'acp';
    }

    private async ensureStarted(): Promise<acp.ClientConnection> {
        if (this.connection) {
            return this.connection;
        }
        if (this.starting) {
            await this.starting;
            return this.connection!;
        }
        this.starting = this.start().then(() => undefined);
        try {
            await this.starting;
            return this.connection!;
        } finally {
            this.starting = undefined;
        }
    }

    private async start(): Promise<void> {
        const binPath = require.resolve('@datalabrotterdam/nova-ai-agent/bin.js');
        const novaHome = await (await import('../storage/NovaHome')).NovaHome.resolve().root;
        this.child = spawn(process.execPath, [binPath, '--acp'], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: {
                ...process.env,
                ELECTRON_RUN_AS_NODE: '1',
                NOVA_AI_HOME: novaHome,
                ...(await this.sessionService.getApiKey()) ? { NOVA_API_KEY: (await this.sessionService.getApiKey())! } : {}
            },
            cwd: vscode.workspace.workspaceFolders?.find((folder) => folder.uri.scheme === 'file')?.uri.fsPath ?? process.cwd()
        });
        this.child.stderr?.on('data', (chunk: Buffer) => {
            const text = chunk.toString().trim();
            if (text) {
                this.diagnostics.info(`Nova agent: ${text}`);
            }
        });
        this.child.on('exit', (code, signal) => {
            this.diagnostics.error(`Nova agent process exited (code ${code}, signal ${signal}).`);
            this.connection = undefined;
            this.child = undefined;
        });
        if (!this.child.stdout || !this.child.stdin) {
            throw new Error('Could not open stdio for the Nova agent process.');
        }

        this.diagnostics.info(`Nova agent process started (pid ${this.child.pid}).`);
        this.app = acp.client({ name: 'nova-ai-vscode' });
        this.connection = this.app.connect(acp.ndJsonStream(
            // The agent writes JSON-RPC lines to its stdout and reads ours.
            // ndJsonStream(output, input): what we write, what we read.
            new WritableStream<Uint8Array>({
                write: (chunk) => new Promise<void>((resolve, reject) => {
                    this.child?.stdin?.write(chunk, (error) => (error ? reject(error) : resolve()));
                })
            }),
            this.child.stdout as unknown as ReadableStream<Uint8Array>
        ));
        await this.connection.agent.request(acp.methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
            clientInfo: { name: 'nova-ai-vscode', version: vscode.extensions.getExtension('datalabrotterdam.nova-ai-vscode')?.packageJSON?.version ?? '0.0.0' }
        });
    }

    /**
     * Opens a session in `cwd` and runs one prompt turn, routing the agent's
     * `session/update` notifications to the caller's event callbacks.
     */
    public async runTurn(cwd: string, prompt: string, options: AcpTurnOptions, token: vscode.CancellationToken): Promise<acp.PromptResponse> {
        const connection = await this.ensureStarted();
        this.app!
            .onRequest(acp.methods.client.session.requestPermission, (context) => options.permission(context.params).then((outcome) => ({ outcome })))
            .onRequest(acp.methods.client.fs.readTextFile, async (context) => {
                const reader = options.readTextFile;
                const content = reader
                    ? await reader(context.params.path, context.params.line ?? undefined, context.params.limit ?? undefined)
                    : (await import('node:fs/promises')).readFile(context.params.path, 'utf8');
                return { content: await content };
            })
            .onRequest(acp.methods.client.fs.writeTextFile, async (context) => {
                const writer = options.writeTextFile;
                if (writer) {
                    await writer(context.params.path, context.params.content);
                } else {
                    await (await import('node:fs/promises')).writeFile(context.params.path, context.params.content, 'utf8');
                }
            })
            .onNotification(acp.methods.client.session.update, (context) => {
                if (context.params.sessionId !== session?.sessionId) {
                    return;
                }
                const update = context.params.update;
                switch (update.sessionUpdate) {
                    case 'agent_message_chunk':
                        if (update.content.type === 'text') {
                            options.events.message(update.content.text);
                        }
                        break;
                    case 'agent_thought_chunk':
                        if (update.content.type === 'text') {
                            options.events.thought(update.content.text);
                        }
                        break;
                    case 'tool_call':
                    case 'tool_call_update':
                        options.events.toolCall(update);
                        break;
                    case 'plan':
                        options.events.plan(update.entries);
                        break;
                    default:
                        break;
                }
            });

        const session = await connection.agent.buildSession(cwd).start();
        token.onCancellationRequested(() => {
            void connection.agent.request(acp.methods.agent.session.cancel, { sessionId: session.sessionId });
        });
        try {
            return await session.prompt([{ type: 'text', text: prompt }]);
        } finally {
            session.dispose();
        }
    }

    public dispose(): void {
        if (this.child) {
            // Closing stdin lets the agent cancel running turns, save history and exit.
            this.child.stdin?.end();
            this.child.kill();
            this.child = undefined;
        }
        this.connection = undefined;
        this.app = undefined;
    }
}
