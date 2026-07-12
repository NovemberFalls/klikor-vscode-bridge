/**
 * Klikor Bridge — wire protocol (pure, vscode-free).
 *
 * Deliberately has ZERO dependency on the `vscode` module so it can be
 * compiled with plain `tsc` and unit-tested with plain Node (see
 * test/protocol-smoke.js) without spinning up the extension host.
 * extension.ts imports this module and is the only place that touches the
 * `vscode` API.
 *
 * Frozen wire format (matches Klikor's vscodeService.js exactly):
 *   Envelope (both directions): { id: "<MessageClassName>", data: "<JSON-stringified payload>" }
 *   i.e. `data` is a STRING containing JSON — double-encoded, not a nested object.
 */
'use strict';

export interface Envelope {
    id: string;
    data: string;
}

export interface DecodedFrame<T = unknown> {
    id: string;
    payload: T;
}

/** Encode an outbound frame: { id, data: JSON.stringify(payload) }. */
export function encodeEnvelope(id: string, payload: unknown): string {
    const envelope: Envelope = { id, data: JSON.stringify(payload) };
    return JSON.stringify(envelope);
}

/**
 * Decode a raw inbound frame.
 *
 * Returns null if the frame is not a well-formed envelope (not JSON, or
 * missing/non-string `id`) — the caller silently ignores it, mirroring the
 * server's own `_handleMessage` (never throw on a malformed frame).
 *
 * If `data` is present but is not valid JSON, `payload` falls back to `{}`
 * rather than throwing — same fallback behavior as the server.
 */
export function decodeEnvelope<T = unknown>(raw: string): DecodedFrame<T> | null {
    let frame: unknown;
    try {
        frame = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!frame || typeof (frame as Envelope).id !== 'string') return null;

    const envelope = frame as Envelope;
    let payload: unknown = {};
    if (envelope.data) {
        try {
            payload = JSON.parse(envelope.data);
        } catch {
            payload = {};
        }
    }
    return { id: envelope.id, payload: payload as T };
}

export type ParsedArguments = { hasArgs: true; arg: unknown } | { hasArgs: false };

/**
 * ExecuteCommandMessage `arguments` parsing rule:
 *   - `arguments` is itself a JSON string.
 *   - `JSON.parse(arguments)` is attempted; if that throws, fall back to "no args".
 *   - If the parsed value is truthy, it is used as a SINGLE argument to
 *     `vscode.commands.executeCommand` (not spread).
 *   - If the parsed value is falsy (0, false, null, "", NaN) — or parsing
 *     failed, or the input was empty/absent — `executeCommand` is called with
 *     no arguments at all.
 */
export function parseExecuteCommandArguments(argumentsStr: string | undefined | null): ParsedArguments {
    if (!argumentsStr) return { hasArgs: false };
    let parsed: unknown;
    try {
        parsed = JSON.parse(argumentsStr);
    } catch {
        return { hasArgs: false };
    }
    if (parsed) return { hasArgs: true, arg: parsed };
    return { hasArgs: false };
}

// ─── Inbound payload shapes ─────────────────────────────────────────────────

export interface ExecuteCommandPayload {
    command: string;
    arguments: string;
}

export interface ExecuteTerminalCommandPayload {
    command: string;
}

export interface CreateTerminalPayload {
    name?: string;
    preserveFocus?: boolean;
    shellPath?: string;
    shellArgs?: string[];
    workingDirectory?: string;
    environment?: Record<string, string>;
}

export interface InsertSnippetPayload {
    name: string;
}

export interface OpenFolderPayload {
    path: string;
    newWindow: boolean;
}

export interface ActiveSessionChangedPayload {
    sessionId: string | null;
}

// ─── Outbound payload shapes ────────────────────────────────────────────────

export interface ChangeActiveSessionPayload {
    sessionId: string;
}

// ─── Known message ids ──────────────────────────────────────────────────────

export const MessageId = {
    // Inbound (Klikor -> extension)
    ExecuteCommand: 'ExecuteCommandMessage',
    ExecuteTerminalCommand: 'ExecuteTerminalCommandMessage',
    CreateTerminal: 'CreateTerminalMessage',
    InsertSnippet: 'InsertSnippetMessage',
    OpenFolder: 'OpenFolderMessage',
    ActiveSessionChanged: 'ActiveSessionChangedMessage',
    // Outbound (extension -> Klikor)
    ChangeActiveSession: 'ChangeActiveSessionMessage',
} as const;
