import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { encode as encodeCbor } from 'cbor-x';
import { HubConnection, HubServer } from '../dist/runtime/hub-transport.js';
import { RuntimeHost } from '../dist/session_api.public.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const output = join(root, 'build', 'Debug');
const harness = join(root, 'executable', 'homegrowth_harness.exe');
const native = join(output, 'session_runtime_v2.exe');

test('library sends reply_address and consumes transport receipts before EventPort payload', async () => {
    const commands = 'session.example.commands';
    const events = 'session.example.events';
    const incoming = [
        { kind: 4, message_id: 'message-1', status: 'accepted' },
        { kind: 4, message_id: 'message-1', status: 'delivered' },
        { kind: 3, payload: Buffer.from(encodeCbor([1, 2, 'sessions_v2', 2, 'event', [], {}])) },
    ];
    const sent = [];
    const transport = {
        async command(op, fields) {
            if (op === 2) { sent.push(fields); return { message_id: 'message-1' }; }
            return incoming.shift();
        },
        stop() {},
    };
    const connection = new HubConnection(transport, 'events-handle', commands, events);
    assert.equal((await connection.send([1n, 2])).error, null);
    assert.equal(sent[0].address, commands);
    assert.equal(sent[0].reply_address, events);
    const received = await connection.receive();
    assert.equal(received.error, null);
    assert.deepEqual(received.value, [1, 2, 'sessions_v2', 2, 'event', [], {}]);
    connection.closeTransport();
});

test('library reports failed receipt with message identity', async () => {
    const transport = { async command() { return { kind: 4, message_id: 'message-42', status: 'failed' }; }, stop() {} };
    const connection = new HubConnection(transport, 'handle', 'session.x.commands', 'session.x.events');
    const received = await connection.receive();
    assert.equal(received.error.operation, 'hub_delivery');
    assert.equal(received.error.data[0].message_id, 'message-42');
    assert.equal(received.error.data[0].delivery_status, 'failed');
    connection.closeTransport();
});

test('native consumes unconfirmed EventPort delivery receipt after the 30s deadline',
    { skip: process.platform !== 'win32' || !existsSync(harness) || !existsSync(native), timeout: 45000 },
    async () => {
        const endpoint = '\\\\.\\pipe\\hh-session-runtime-' + randomUUID();
        const opened = await HubServer.open(endpoint, harness, ['--', 'session_runtime_v2']);
        assert.equal(opened.error, null, JSON.stringify(opened.error));
        const server = opened.value;
        const abort = new AbortController();
        try {
            // Address .events is registered, but nobody calls receive(): no ACK.
            const child = spawn(native, [endpoint], {
                stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, signal: abort.signal,
            });
            let stderr = '';
            child.stderr.on('data', data => { stderr += data.toString(); });
            const exit = await new Promise((resolveExit, reject) => {
                child.once('error', reject);
                child.once('exit', (code, signal) => resolveExit({ code, signal }));
            });
            assert.equal(exit.code, 1, stderr);
            const error = JSON.parse(stderr.trim());
            assert.equal(error.operation, 'hub_event_delivery');
            assert.equal(error.type, 'dependency_error');
            assert.equal(error.data[0].status, 'unconfirmed');
            assert.match(error.data[0].message_id, /^message-\d+$/);
            assert.match(error.data[0].address, /^session\..+\.events$/);
        } finally {
            abort.abort();
            const closed = await server.close();
            assert.equal(closed.error, null, JSON.stringify(closed.error));
        }
    });

test('native EventPort forwarding remains healthy after a burst of over 227 events', {
    skip: process.platform !== 'win32' || !existsSync(harness) || !existsSync(native),
    timeout: 60000,
}, async () => {
    // The standalone Session binary is built independently of the live
    // production executable (Windows can lock the active job_owner.exe).
    const host = new RuntimeHost({
        listen: name => HubServer.open(name, harness, ['--', 'session_runtime_v2']),
        spawn(_path, endpoint) {
            return { value: spawn(native, [endpoint], {
                stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
            }), error: null };
        },
    });
    const opened = await host.openRuntime(native);
    assert.equal(opened.error, null, JSON.stringify(opened.error));
    const id = opened.value.runtime_id;
    try {
        const ready = await host.receiveRuntime(id);
        assert.equal(ready.error, null, JSON.stringify(ready.error));
        assert.equal(ready.value.kind, 'ready');

        // request_status before registration deliberately emits a nonfatal
        // command_failed EventPort event. It exercises the full native/Hub/
        // TypeScript delivery bridge without touching a model or workspace.
        const total = 300;
        for (let command = 1; command <= total; command++) {
            const sent = await host.sendRuntime(id, [command, 10]);
            assert.equal(sent.error, null, JSON.stringify(sent.error));
        }
        const ids = [];
        for (let count = 0; count < total; count++) {
            const received = await host.receiveRuntime(id);
            assert.equal(received.error, null, JSON.stringify(received.error));
            assert.equal(received.value.kind, 'command_failed');
            ids.push(Number(received.value.command_id));
        }
        assert.deepEqual(ids, Array.from({ length: total }, (_, i) => i + 1));
        assert.equal(host.checkRuntimeHealth(id).error, null,
            'A completed 300-event burst must not produce unconfirmed receipts');
    } finally {
        const closed = await host.closeRuntime(id);
        assert.equal(closed.error, null, JSON.stringify(closed.error));
    }
});
