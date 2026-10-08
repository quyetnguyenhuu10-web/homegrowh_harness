import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { normalize_error } from "@hh/plugin-loader";

export type LockedFile = { read(): Promise<string>; write(text: string): Promise<void>; close(): Promise<void> };

/** Exclusive native handle. No polling, lock files, retries or recovery policy. */
export async function lockFile(path: string): Promise<LockedFile> {
    const error = (cause: unknown) => normalize_error(cause, { source: "file_lock", operation: "file", data: [{ path }] });
    if (process.platform !== "win32") throw error({ source: "file_lock", operation: "open",
        type: "unsupported_platform", message: "This file lock backend requires Windows", data: [{ platform: process.platform }], causes: [] });
    try {
        const source = await readFile(fileURLToPath(new URL("./windows/file.ps1", import.meta.url)), "utf8");
        const command = source.replace(/^param[^\n]*\n/, "$Path = $env:HH_LOCK_TARGET\n");
        const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")],
            { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HH_LOCK_TARGET: path } });
        const lines = createInterface({ input: child.stdout });
        const replies: any[] = [];
        let waiter: { resolve(value: any): void; reject(cause: unknown): void } | undefined;
        let failure: unknown;
        let stderr = "";
        let closing = false;
        const fail = (cause: unknown) => { failure = error(cause); waiter?.reject(failure); waiter = undefined; };
        child.on("error", fail);
        child.stdin.on("error", fail);
        child.stdout.on("error", fail);
        child.stderr.on("data", chunk => { stderr += chunk.toString(); });
        const exited = new Promise<void>(resolve => child.once("close", (code, signal) => {
            if (!(closing && code === 0 && signal === null && waiter === undefined)) {
                fail({ source: "file_lock", operation: "transport", type: "process_exit",
                    message: "File handle process exited", data: [{ code, signal, stderr, path }], causes: [] });
            }
            resolve();
        }));
        lines.on("line", line => {
            try {
                const reply = JSON.parse(line);
                if (waiter) { waiter.resolve(reply); waiter = undefined; } else replies.push(reply);
            } catch (cause) { fail(cause); }
        });
        async function receive() {
            const reply = replies.length ? replies.shift() : failure ? await Promise.reject(failure)
                : await new Promise<any>((resolve, reject) => { waiter = { resolve, reject }; });
            if (reply.error) throw reply.error;
            return reply.value;
        }
        let tail: Promise<unknown> = Promise.resolve();
        const send = (operation: string, text?: string) => {
            const next = tail.then(async () => {
                if (failure) throw failure;
                child.stdin.write(JSON.stringify({ operation, text }) + "\n");
                return receive();
            });
            tail = next.catch(() => {});
            return next;
        };
        try { await receive(); } catch (cause) { child.stdin.end(); await exited; throw cause; }
        let closed: Promise<void> | undefined;
        return { read: () => send("read"), write: async text => { await send("write", text); },
            close: () => closed ??= (async () => {
                closing = true;
                try { await send("close"); } finally { child.stdin.end(); await exited; lines.close(); }
            })() };
    } catch (cause) { throw error(cause); }
}
