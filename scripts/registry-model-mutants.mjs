#!/usr/bin/env node
/**
 * Proves the registry model check can fail. Each mutant puts one real past bug back into a copy of `src/`, runs
 * `test/registry.model.test.ts` against the copy, and requires the check to fail with the expected counterexample.
 * Exits non-zero if any mutant survives or no longer applies to the current code.
 *
 *   node scripts/registry-model-mutants.mjs
 */
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const repo = path.resolve(import.meta.dirname, "..")

/** `find` must occur exactly once in `file`; the mutant replaces it with `replace`. */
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
    find: "    this.#reclaimAddresses(keys, now)\n",
    replace: "",
    expect: "no present device"
  },
  {
    bug: "#4: a live printer that lost its address to another printer sent no event",
    file: "src/registry.ts",
    find: "this.#reclaimed.push({ _tag: \"DeviceUpdated\", device, formerIds: [] })",
    replace: "",
    expect: "both at 192.0.2.41"
  },
  {
    bug: "#5: the device that takes an address was reported before the device that lost it",
    file: "src/discover.ts",
    find: "  for (const reclaimed of registry.takeReclaimed()) onEvent(reclaimed)\n  if (event) onEvent(event)\n",
    replace: "  if (event) onEvent(event)\n  for (const reclaimed of registry.takeReclaimed()) onEvent(reclaimed)\n",
    expect: "both at"
  },
  {
    bug: "4435b5a: a DeviceUpdated from address expiry did not restart the DeviceSeen interval",
    file: "src/registry.ts",
    find: "      draft.reportedFields = fieldsOf(device)\n      draft.reportedSeenMs = now\n",
    replace: "      draft.reportedFields = fieldsOf(device)\n",
    expect: "inside sightingEveryMs"
  },
  {
    bug: "this PR: a stale ARP entry linked two printers through the departed printer's MAC",
    file: "src/registry.ts",
    find: "    if (this.#serialsLinkedBy(keys).size > 1) return undefined\n",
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
