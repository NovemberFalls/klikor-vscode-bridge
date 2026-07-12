#!/usr/bin/env node
/**
 * Protocol smoke test — exercises the COMPILED protocol module
 * (../out/protocol.js, emitted by `tsc`) with no VS Code involved at all.
 *
 * Covers:
 *   1. encodeEnvelope/decodeEnvelope round-trip over a REAL WebSocket
 *      connection (a scratch `ws` server + client on 127.0.0.1, matching the
 *      exact wire shape Klikor's vscodeService.js speaks/expects).
 *   2. decodeEnvelope's malformed-frame handling (non-JSON, missing id).
 *   3. parseExecuteCommandArguments's truthy-parse-vs-no-args rules.
 *
 * Run with `npm run test:protocol` (compiles first) or directly with
 * `node test/protocol-smoke.js` after a manual `npm run compile`.
 *
 * Exits 0 on all-pass, 1 on any failure — safe for CI use.
 */
'use strict';

const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');

const protocolPath = path.join(__dirname, '..', 'out', 'protocol.js');
let protocol;
try {
    protocol = require(protocolPath);
} catch (err) {
    console.error(`FAIL: could not load compiled protocol module at ${protocolPath}`);
    console.error('      Did you run `npm run compile` (or `npm run test:protocol`) first?');
    console.error(err.message);
    process.exit(1);
}

const { encodeEnvelope, decodeEnvelope, parseExecuteCommandArguments, MessageId } = protocol;

let passed = 0;
let failed = 0;

function assertEqual(actual, expected, label) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (ok) {
        passed++;
        console.log(`  PASS ${label}`);
    } else {
        failed++;
        console.log(`  FAIL ${label}`);
        console.log(`       expected: ${JSON.stringify(expected)}`);
        console.log(`       actual:   ${JSON.stringify(actual)}`);
    }
}

function assertTrue(cond, label) {
    if (cond) {
        passed++;
        console.log(`  PASS ${label}`);
    } else {
        failed++;
        console.log(`  FAIL ${label}`);
    }
}

// ── 1. Pure encode/decode round-trip (no network) ───────────────────────────

console.log('\n[1] encodeEnvelope / decodeEnvelope — pure round-trip');
{
    const payload = { command: 'workbench.action.debug.start', arguments: '' };
    const raw = encodeEnvelope(MessageId.ExecuteCommand, payload);

    // Wire shape check: `data` must be a STRING containing JSON, not nested.
    const parsedFrame = JSON.parse(raw);
    assertEqual(typeof parsedFrame.data, 'string', 'encoded frame.data is a string (double-encoded)');
    assertEqual(parsedFrame.id, 'ExecuteCommandMessage', 'encoded frame.id matches MessageId.ExecuteCommand');

    const decoded = decodeEnvelope(raw);
    assertEqual(decoded.id, 'ExecuteCommandMessage', 'round-trip id matches');
    assertEqual(decoded.payload, payload, 'round-trip payload matches original object');
}

// ── 2. Malformed-frame handling ──────────────────────────────────────────────

console.log('\n[2] decodeEnvelope — malformed input handling');
{
    assertEqual(decodeEnvelope('not json at all'), null, 'non-JSON raw frame -> null');
    assertEqual(decodeEnvelope(JSON.stringify({ data: '{}' })), null, 'missing id -> null');
    assertEqual(decodeEnvelope(JSON.stringify({ id: 42, data: '{}' })), null, 'non-string id -> null');
    // data present but not valid JSON -> payload falls back to {} rather than throwing.
    const decoded = decodeEnvelope(JSON.stringify({ id: 'ExecuteCommandMessage', data: '{not valid json' }));
    assertTrue(decoded !== null, 'invalid data JSON still yields a frame (does not throw)');
    assertEqual(decoded.payload, {}, 'invalid data JSON falls back to {} payload');
}

// ── 3. ExecuteCommandMessage arguments-parsing rules ─────────────────────────

console.log('\n[3] parseExecuteCommandArguments — truthy-parse vs no-args rules');
{
    assertEqual(parseExecuteCommandArguments(''), { hasArgs: false }, 'empty string -> no args');
    assertEqual(parseExecuteCommandArguments(undefined), { hasArgs: false }, 'undefined -> no args');
    assertEqual(parseExecuteCommandArguments(null), { hasArgs: false }, 'null -> no args');
    assertEqual(parseExecuteCommandArguments('not json'), { hasArgs: false }, 'unparseable string -> no args (swallowed)');
    assertEqual(parseExecuteCommandArguments('0'), { hasArgs: false }, 'parses to falsy 0 -> no args');
    assertEqual(parseExecuteCommandArguments('false'), { hasArgs: false }, 'parses to falsy false -> no args');
    assertEqual(parseExecuteCommandArguments('null'), { hasArgs: false }, 'parses to falsy null -> no args');
    assertEqual(parseExecuteCommandArguments('""'), { hasArgs: false }, 'parses to falsy empty string -> no args');

    assertEqual(parseExecuteCommandArguments('{"foo":"bar"}'), { hasArgs: true, arg: { foo: 'bar' } }, 'truthy object -> single arg');
    assertEqual(parseExecuteCommandArguments('[1,2,3]'), { hasArgs: true, arg: [1, 2, 3] }, 'truthy array -> single arg');
    assertEqual(parseExecuteCommandArguments('"hello"'), { hasArgs: true, arg: 'hello' }, 'truthy string -> single arg');
    assertEqual(parseExecuteCommandArguments('1'), { hasArgs: true, arg: 1 }, 'truthy number -> single arg');
}

// ── 4. Real WebSocket round-trip on a scratch port ───────────────────────────
// Mirrors exactly what Klikor's vscodeService.js does: server sends
// ExecuteCommandMessage, client decodes + would call executeCommand(...);
// client sends ChangeActiveSessionMessage, server decodes it.

console.log('\n[4] Real WebSocket round-trip (scratch server + client)');

function runNetworkTest() {
    return new Promise((resolve, reject) => {
        const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });

        const finish = (err) => {
            wss.close();
            if (err) reject(err);
            else resolve();
        };

        const timeout = setTimeout(() => finish(new Error('network test timed out after 5s')), 5000);

        wss.once('listening', () => {
            const { port } = wss.address();
            const testSessionId = 'test-session-abc123';

            wss.on('connection', (serverSocket, req) => {
                assertEqual(
                    req.headers['x-vssessionid'],
                    testSessionId,
                    'server sees X-VSSessionID header from client handshake'
                );

                // Send an ExecuteCommandMessage down to the client, exactly as
                // Klikor's vscodeService._send() does.
                const outbound = encodeEnvelope(MessageId.ExecuteCommand, {
                    command: 'workbench.action.debug.start',
                    arguments: '',
                });
                serverSocket.send(outbound);

                serverSocket.on('message', (raw) => {
                    const decoded = decodeEnvelope(raw.toString());
                    assertTrue(decoded !== null, 'server decodes inbound ChangeActiveSessionMessage frame');
                    assertEqual(decoded.id, MessageId.ChangeActiveSession, 'server sees correct message id');
                    assertEqual(decoded.payload, { sessionId: testSessionId }, 'server sees correct sessionId payload');
                    clearTimeout(timeout);
                    finish();
                });
            });

            const client = new WebSocket(`ws://127.0.0.1:${port}`, {
                headers: { 'X-VSSessionID': testSessionId },
            });

            client.on('message', (raw) => {
                const decoded = decodeEnvelope(raw.toString());
                assertTrue(decoded !== null, 'client decodes inbound ExecuteCommandMessage frame');
                assertEqual(decoded.id, MessageId.ExecuteCommand, 'client sees correct message id');

                const parsed = parseExecuteCommandArguments(decoded.payload.arguments);
                assertEqual(parsed, { hasArgs: false }, 'client resolves empty arguments string to no-args call');

                // Reply with ChangeActiveSessionMessage, exactly as the
                // extension does on focus / status-bar click.
                const reply = encodeEnvelope(MessageId.ChangeActiveSession, { sessionId: testSessionId });
                client.send(reply);
            });

            client.on('error', (err) => {
                clearTimeout(timeout);
                finish(err);
            });
        });

        wss.once('error', (err) => {
            clearTimeout(timeout);
            finish(err);
        });
    });
}

runNetworkTest()
    .then(() => {
        console.log(`\n${passed} passed, ${failed} failed.`);
        process.exit(failed === 0 ? 0 : 1);
    })
    .catch((err) => {
        console.error(`\nFAIL network test threw: ${err.message}`);
        console.log(`\n${passed} passed, ${failed + 1} failed.`);
        process.exit(1);
    });
