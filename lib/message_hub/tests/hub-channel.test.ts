import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { HubChannel } from "../ts/hub-channel.js"

const executable = resolve(import.meta.dir, "../../../executable/homegrowth_harness.exe")
const native = process.platform === "win32" && existsSync(executable)

function clientsFor(tag: string): number {
  const output = execFileSync("powershell.exe", ["-NoProfile", "-Command",
    `@(Get-CimInstance Win32_Process -Filter "Name = 'homegrowth_harness.exe'" | Where-Object { $_.CommandLine -like '*${tag}*' }).Count`],
  { encoding: "utf8", timeout: 5000 }).trim()
  return Number(output)
}

async function expectProcesses(tag: string, count: number): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (clientsFor(tag) === count) return
    await Bun.sleep(100)
  }
  expect(clientsFor(tag)).toBe(count)
}

test.skipIf(!native)("HubChannel reuses first receiver, releases idle mailbox, and retains ACK ownership", async () => {
  const tag = `hh-opt-${randomUUID()}`
  const endpoint = `\\\\.\\pipe\\${tag}`
  const owner = await HubChannel.own(endpoint, executable)
  let peer: HubChannel | undefined
  try {
    await expectProcesses(tag, 2) // native server + first client
    const senderHandle = await owner.register(`${tag}.sender`)
    await expectProcesses(tag, 2) // first mailbox reuses native sender
    peer = await HubChannel.connect(endpoint, executable)
    const inboxHandle = await peer.register(`${tag}.inbox`)
    await expectProcesses(tag, 3)

    const body = Uint8Array.from([0, 1, 255, 42])
    const received = owner.receive(senderHandle)
    await peer.send(`${tag}.sender`, body)
    expect((await received).payload).toEqual(body)

    const delivered = peer.receive(inboxHandle)
    const id = await owner.send(`${tag}.inbox`, body, `${tag}.sender`)
    expect((await delivered).payload).toEqual(body)
    const receipts = [await owner.receive(senderHandle), await owner.receive(senderHandle)]
    expect(receipts.map(packet => packet.status)).toEqual(["accepted", "delivered"])
    expect(receipts.map(packet => packet.message_id)).toEqual([id, id])

    const temporaryHandle = await owner.register(`${tag}.temporary`)
    await expectProcesses(tag, 4)
    await owner.unregister(temporaryHandle)
    await expectProcesses(tag, 3)
    await expect(owner.send(`${tag}.temporary`, body)).rejects.toMatchObject({ type: "address_not_found" })

    await owner.unregister(senderHandle)
    await expectProcesses(tag, 3) // keep the default sender, now unregistered
    const replacement = await owner.register(`${tag}.replacement`)
    await expectProcesses(tag, 3)
    const next = owner.receive(replacement)
    await peer.send(`${tag}.replacement`, body)
    expect((await next).payload).toEqual(body)
  } finally {
    peer?.close()
    owner.close()
  }
  await expectProcesses(tag, 0)
}, 60000)
