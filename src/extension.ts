/**
 * Klikor Bridge
 *
 * WebSocket CLIENT that connects OUT to Klikor's `vscodeService` (the desktop
 * app hosts the server at ws://127.0.0.1:48969 by default). Klikor is always
 * the server; this extension is always the client — same role split as the
 * abandoned nicollasr.vscode-streamdeck extension it replaces.
 *
 * The wire protocol is FROZEN (Klikor's backend already ships it) — see
 * ./protocol.ts for the exact envelope + parsing rules. This file is the only
 * place that touches the `vscode` API; protocol.ts stays vscode-free so it
 * can be unit-tested with plain Node.
 */
'use strict';

import * as vscode from 'vscode';
import WebSocket from 'ws';
import {
    encodeEnvelope,
    decodeEnvelope,
    parseExecuteCommandArguments,
    MessageId,
    ExecuteCommandPayload,
    ExecuteTerminalCommandPayload,
    CreateTerminalPayload,
    InsertSnippetPayload,
    OpenFolderPayload,
    ActiveSessionChangedPayload,
} from './protocol';

const RECONNECT_DELAY_MS = 5000;

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let statusBarItem: vscode.StatusBarItem;
let outputChannel: vscode.OutputChannel;
let connected = false;
let isActiveWindow = false;
let deactivated = false; // guards against reconnecting/logging after deactivate()

// ─── Config ─────────────────────────────────────────────────────────────────

function getConfig(): { host: string; port: number } {
    const config = vscode.workspace.getConfiguration('klikor');
    return {
        host: config.get<string>('serverHost', '127.0.0.1'),
        port: config.get<number>('serverPort', 48969),
    };
}

function log(message: string): void {
    if (!outputChannel) return;
    outputChannel.appendLine(`[${new Date().toISOString()}] ${message}`);
}

// ─── Status bar ─────────────────────────────────────────────────────────────

function updateStatusBar(): void {
    if (!statusBarItem) return;
    if (connected && isActiveWindow) {
        statusBarItem.text = '$(star-full) Klikor';
        statusBarItem.tooltip = 'Klikor Bridge: connected — this window is the active Klikor target. Click to reclaim it.';
    } else if (connected) {
        statusBarItem.text = '$(check) Klikor';
        statusBarItem.tooltip = 'Klikor Bridge: connected. Click to make this window the active Klikor target.';
    } else {
        statusBarItem.text = '$(plug) Klikor: Off';
        statusBarItem.tooltip = 'Klikor Bridge: not connected to the Klikor desktop app. Enable the integration in Klikor → Settings → Developer → VS Code, then click to retry now.';
    }
    statusBarItem.show();
}

// ─── Socket lifecycle ───────────────────────────────────────────────────────

function scheduleReconnect(): void {
    if (deactivated) return;
    if (reconnectTimer) return; // guard: only one reconnect timer ever exists
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectSocket();
    }, RECONNECT_DELAY_MS);
}

function cancelReconnect(): void {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
}

/** Tears down the current socket (if any) and resets connection state. */
function teardownSocket(): void {
    if (ws) {
        // Detach listeners first so terminate() doesn't re-enter our own
        // close/error handlers (which would double-schedule reconnects).
        ws.removeAllListeners();
        try {
            ws.terminate();
        } catch {
            /* already dead */
        }
        ws = null;
    }
    connected = false;
    isActiveWindow = false;
}

function connectSocket(): void {
    if (deactivated) return;
    teardownSocket();

    const { host, port } = getConfig();
    const url = `ws://${host}:${port}`;
    log(`Connecting to ${url} ...`);

    let socket: WebSocket;
    try {
        socket = new WebSocket(url, {
            headers: { 'X-VSSessionID': vscode.env.sessionId },
        });
    } catch (err) {
        log(`Failed to open socket: ${(err as Error).message}`);
        scheduleReconnect();
        return;
    }
    ws = socket;

    socket.on('open', () => {
        if (ws !== socket) return; // superseded by a newer attempt
        connected = true;
        log('Connected to Klikor.');
        updateStatusBar();
        sendChangeActiveSession();
    });

    socket.on('message', (data: WebSocket.RawData) => {
        if (ws !== socket) return;
        handleInboundMessage(data.toString());
    });

    socket.on('close', () => {
        if (ws !== socket) return; // already torn down elsewhere
        log('Disconnected from Klikor.');
        teardownSocket();
        updateStatusBar();
        scheduleReconnect();
    });

    socket.on('error', (err) => {
        if (ws !== socket) return;
        log(`Socket error: ${err.message}`);
        // 'close' normally follows 'error' for ws sockets, but tear down and
        // schedule here too defensively — scheduleReconnect()'s single-timer
        // guard makes a double call harmless either way.
        teardownSocket();
        updateStatusBar();
        scheduleReconnect();
    });
}

function sendChangeActiveSession(): void {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const frame = encodeEnvelope(MessageId.ChangeActiveSession, { sessionId: vscode.env.sessionId });
    try {
        ws.send(frame);
    } catch (err) {
        log(`Failed to send ChangeActiveSessionMessage: ${(err as Error).message}`);
    }
}

// ─── Inbound message handling ──────────────────────────────────────────────

/**
 * Never throw out of here — the whole dispatch is wrapped in try/catch, and
 * every async handler below catches its own errors before this function
 * would ever see them (so an unhandled rejection can't leak either).
 */
function handleInboundMessage(raw: string): void {
    try {
        const decoded = decodeEnvelope(raw);
        if (!decoded) return; // malformed frame — ignore
        dispatch(decoded.id, decoded.payload);
    } catch (err) {
        log(`Error handling inbound message: ${(err as Error).message}`);
    }
}

function dispatch(id: string, payload: unknown): void {
    switch (id) {
        case MessageId.ExecuteCommand:
            handleExecuteCommand(payload as ExecuteCommandPayload).catch((err) =>
                log(`ExecuteCommandMessage handler failed: ${(err as Error).message}`)
            );
            break;
        case MessageId.ExecuteTerminalCommand:
            handleExecuteTerminalCommand(payload as ExecuteTerminalCommandPayload);
            break;
        case MessageId.CreateTerminal:
            handleCreateTerminal(payload as CreateTerminalPayload);
            break;
        case MessageId.InsertSnippet:
            handleInsertSnippet(payload as InsertSnippetPayload).catch((err) =>
                log(`InsertSnippetMessage handler failed: ${(err as Error).message}`)
            );
            break;
        case MessageId.OpenFolder:
            handleOpenFolder(payload as OpenFolderPayload).catch((err) =>
                log(`OpenFolderMessage handler failed: ${(err as Error).message}`)
            );
            break;
        case MessageId.ActiveSessionChanged:
            handleActiveSessionChanged(payload as ActiveSessionChangedPayload);
            break;
        default:
            // Unknown ids are silently ignored — protocol may grow ahead of
            // this client's support for it.
            break;
    }
}

async function handleExecuteCommand(payload: ExecuteCommandPayload): Promise<void> {
    if (!payload || typeof payload.command !== 'string' || !payload.command) return;
    const parsed = parseExecuteCommandArguments(payload.arguments);
    try {
        if (parsed.hasArgs) {
            await vscode.commands.executeCommand(payload.command, parsed.arg);
        } else {
            await vscode.commands.executeCommand(payload.command);
        }
    } catch (err) {
        log(`executeCommand("${payload.command}") failed: ${(err as Error).message}`);
    }
}

function handleExecuteTerminalCommand(payload: ExecuteTerminalCommandPayload): void {
    if (!payload || typeof payload.command !== 'string') return;
    const terminal = vscode.window.activeTerminal;
    if (!terminal) return; // no active terminal — no-op per spec
    terminal.show(true);
    terminal.sendText(payload.command);
}

function handleCreateTerminal(payload: CreateTerminalPayload): void {
    if (!payload) return;
    const terminal = vscode.window.createTerminal({
        name: payload.name,
        shellPath: payload.shellPath,
        shellArgs: payload.shellArgs,
        cwd: payload.workingDirectory,
        env: payload.environment,
    });
    terminal.show(payload.preserveFocus);
}

async function handleInsertSnippet(payload: InsertSnippetPayload): Promise<void> {
    if (!payload || typeof payload.name !== 'string') return;
    try {
        await vscode.commands.executeCommand('editor.action.insertSnippet', { name: payload.name });
    } catch (err) {
        log(`insertSnippet("${payload.name}") failed: ${(err as Error).message}`);
    }
}

async function handleOpenFolder(payload: OpenFolderPayload): Promise<void> {
    if (!payload || typeof payload.path !== 'string' || !payload.path) return;
    try {
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(payload.path), !!payload.newWindow);
    } catch (err) {
        log(`openFolder("${payload.path}") failed: ${(err as Error).message}`);
    }
}

function handleActiveSessionChanged(payload: ActiveSessionChangedPayload): void {
    if (!payload) return;
    isActiveWindow = payload.sessionId === vscode.env.sessionId;
    updateStatusBar();
}

// ─── Extension entry points ─────────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext): void {
    deactivated = false;

    outputChannel = vscode.window.createOutputChannel('Klikor Bridge');
    context.subscriptions.push(outputChannel);

    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.command = 'klikor.activateSession';
    context.subscriptions.push(statusBarItem);
    updateStatusBar();

    context.subscriptions.push(
        vscode.commands.registerCommand('klikor.activateSession', () => {
            sendChangeActiveSession();
        })
    );

    context.subscriptions.push(
        vscode.window.onDidChangeWindowState((state) => {
            if (state.focused) {
                sendChangeActiveSession();
            }
        })
    );

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('klikor.serverHost') || event.affectsConfiguration('klikor.serverPort')) {
                log('klikor.serverHost/serverPort changed — reconnecting.');
                cancelReconnect();
                connectSocket();
            }
        })
    );

    connectSocket();
}

export function deactivate(): void {
    deactivated = true;
    cancelReconnect();
    teardownSocket();
}
