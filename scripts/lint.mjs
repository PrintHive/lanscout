#!/usr/bin/env node
/**
 * Repo rules that TypeScript can't express. Each rule's message names the fix. Run with `pnpm lint`; CI runs it too.
 * `--root <dir>` lints a copy of the repo at `<dir>` instead, to prove a rule fails on a past mistake.
 */
import * as fs from "node:fs"
import * as path from "node:path"

const rootArg = process.argv.indexOf("--root")
const root = rootArg === -1 ? path.resolve(import.meta.dirname, "..") : path.resolve(process.argv[rootArg + 1])
const read = (file) => fs.readFileSync(path.join(root, file), "utf8")
const lineOf = (text, index) => text.slice(0, index).split("\n").length

/** The source text of a class method, from its signature to its closing brace at the same indent. */
const methodSpan = (text, name) => {
  const start = text.search(new RegExp(`^  ${name}\\(`, "m"))
  if (start === -1) return undefined
  const end = text.indexOf("\n  }\n", start)
  return [start, end === -1 ? text.length : end]
}

const rules = [
  {
    name: "registry-report-only",
    why: "A registry event made, or a device's last report written, anywhere but Registry.#report leaves the DeviceSeen throttle and change detection comparing against a stale report (4435b5a, #4).",
    check() {
      const file = "src/registry.ts"
      const text = read(file)
      const span = methodSpan(text, "#report")
      if (!span) return [`${file}: Registry.#report is missing. Every event must be made by it.`]
      const problems = []
      const patterns = [
        [/_tag: "Device(Added|Updated|Gone|Seen)"/g, "makes a device event"],
        [/\.(reportedId|reportedFields|reportedSeenMs|gone)\s*=[^=]/g, "writes a device's last report"]
      ]
      for (const [pattern, what] of patterns) {
        for (const m of text.matchAll(pattern)) {
          if (m.index >= span[0] && m.index < span[1]) continue
          problems.push(`${file}:${lineOf(text, m.index)} ${what} outside Registry.#report. Return this.#report(draft, tag, snapshot(draft), now) instead.`)
        }
      }
      return problems
    }
  }
]

let failed = 0
for (const rule of rules) {
  for (const problem of rule.check()) {
    console.error(`${problem}\n  [${rule.name}] ${rule.why}`)
    failed++
  }
}
if (failed > 0) process.exit(1)
