#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const repo = path.resolve(import.meta.dirname, "..")

const mutants = [
  {
    bug: "4b0981e: a Tailscale peer with no address created a device with no address, and snapshot() threw",
    file: "src/registry.ts",
    find: "if (handler.ips(o as never).length === 0) return undefined",
    replace: "",
    expect: "threw"
  },
  {
    bug: "cfa5c8c: a printer with another serial merged into a gone printer that still held the address",
    file: "src/registry.ts",
    find: "const reclaimed = this.#reclaimAddresses(taken, now)",
    replace: "const reclaimed: ReadonlyArray<DeviceEvent> = []",
    expect: "no present device"
  },
  {
    bug: "#4: a live printer that lost its address to another printer sent no event",
    file: "src/registry.ts",
    find: "if (wasLive && holder.addresses.size > 0) events.push(this.#report(holder, \"DeviceUpdated\", snapshot(holder), now))",
    replace: "",
    expect: "both at 192.0.2.41"
  },
  {
    bug: "#5: the device that takes an address was reported before the device that lost it",
    file: "src/registry.ts",
    find: "return own ? [...reclaimed, own] : reclaimed",
    replace: "return own ? [own, ...reclaimed] : reclaimed",
    expect: "both at"
  },
  {
    bug: "4435b5a: an event made outside #report (address expiry's DeviceUpdated) did not restart the DeviceSeen interval",
    file: "src/registry.ts",
    find: "      events.push(this.#report(draft, \"DeviceUpdated\", snapshot(draft), now))\n",
    replace: "      const device = snapshot(draft)\n      draft.reportedFields = JSON.stringify({ ...device, firstSeenMs: undefined, lastSeenMs: undefined })\n      events.push({ _tag: \"DeviceUpdated\", device, formerIds: [] })\n",
    expect: "inside sightingEveryMs"
  },
  {
    bug: "#8: a stale ARP entry linked two printers through the departed printer's MAC",
    file: "src/registry.ts",
    find: "this.#serialsLinkedBy(keys).size > 1 || ",
    replace: "",
    expect: "two printers merged"
  },
  {
    bug: "cfa5c8c's test: a printer that was already gone got a second DeviceGone when another printer took its address",
    file: "src/registry.ts",
    find: "if (wasLive && holder.addresses.size === 1) events.push",
    replace: "if (holder.reportedId !== undefined && holder.addresses.size === 1) events.push",
    expect: "a device the consumer does not hold"
  },
  {
    bug: "10f6c3c's rule: a device merged with one still live is not announced as new",
    file: "src/registry.ts",
    find: "const wasLive = (draft.reportedId !== undefined && !draft.gone) || absorbedLive",
    replace: "const wasLive = draft.reportedId !== undefined && !draft.gone",
    expect: "a device the consumer already holds"
  },
  {
    bug: "#14: a printer did not take the address of a printer of another kind, so the merge guard dropped it unlisted",
    file: "src/registry.ts",
    find: "return otherSerial || otherKind",
    replace: "return otherSerial",
    expect: "no present device"
  },
  {
    bug: "#14's guard: an observation linking two printer kinds merged them into one record",
    file: "src/registry.ts",
    find: " || this.#printerKindsLinkedBy(o, keys).size > 1",
    replace: "",
    expect: "two printers merged"
  }
]

const runModel = (root) => {
  try {
    execFileSync(process.execPath, [path.join(repo, "node_modules/vitest/vitest.mjs"), "run", "--root", root, "test/registry.model.test.ts"], {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe"
    })
    return { failed: false, output: "" }
  } catch (e) {
    return { failed: true, output: `${e.stdout ?? ""}${e.stderr ?? ""}` }
  }
}

let survivors = 0
for (const m of mutants) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lanscout-mutant-"))
  try {
    fs.cpSync(path.join(repo, "src"), path.join(root, "src"), { recursive: true })
    fs.mkdirSync(path.join(root, "test"))
    fs.copyFileSync(path.join(repo, "test/registry.model.test.ts"), path.join(root, "test/registry.model.test.ts"))
    fs.copyFileSync(path.join(repo, "package.json"), path.join(root, "package.json"))
    fs.symlinkSync(path.join(repo, "node_modules"), path.join(root, "node_modules"), "junction")
    const target = path.join(root, m.file)
    const source = fs.readFileSync(target, "utf8")
    if (source.split(m.find).length !== 2) {
      console.error(`STALE   ${m.bug}\n        ${m.file} no longer contains the code this mutant changes; update it to the current code.`)
      survivors++
      continue
    }
    fs.writeFileSync(target, source.replace(m.find, m.replace))
    const { failed, output } = runModel(root)
    const counterexample = output.match(/\+ Received:\s*\n\s*\n?"([\s\S]*?)"\n/)?.[1]
    if (failed && output.includes(m.expect)) {
      console.log(`CAUGHT  ${m.bug}\n${(counterexample ?? "").replace(/^/gm, "        ")}`)
    } else {
      console.error(`MISSED  ${m.bug}\n        expected a counterexample containing "${m.expect}"\n${output.slice(-1500)}`)
      survivors++
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}
process.exit(survivors === 0 ? 0 : 1)
