#!/usr/bin/env node
/**
 * Repo rules that TypeScript can't express. Each rule's message names the fix. Run with `pnpm lint`; CI runs it too.
 * `--root <dir>` lints a copy of the repo at `<dir>` instead, to prove a rule fails on a past mistake.
 */
import * as fs from "node:fs"
import * as path from "node:path"

const rootArg = process.argv.indexOf("--root")
const root = rootArg === -1 ? path.resolve(import.meta.dirname, "..") : path.resolve(process.argv[rootArg + 1])
const read = (file) => (fs.existsSync(path.join(root, file)) ? fs.readFileSync(path.join(root, file), "utf8") : "")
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

/** Fenced code blocks in a Markdown file: their language, first line number, and text. */
const codeBlocks = (text) =>
  [...text.matchAll(/^```(\w*)\n([\s\S]*?)^```$/gm)].map((m) => ({ lang: m[1], line: lineOf(text, m.index) + 1, code: m[2] }))

/** The field names of an interface, from its source text. */
const fieldsOf = (body) => [...body.matchAll(/^\s+(?:readonly\s+)?(\w+)\??:/gm)].map((m) => m[1])

rules.push(
  {
    name: "readme-cli",
    why: "README commands drifted from the CLI before: `npx lanscout` outlived the rename to @printhive/lanscout (#1).",
    check() {
      const readme = read("README.md")
      const usage = /const USAGE = `([\s\S]*?)`/.exec(read("src/cli.ts"))?.[1] ?? ""
      const flags = new Set([...usage.matchAll(/(?:^|\s)(--?[\w-]+)/g)].map((m) => m[1]))
      const pkg = JSON.parse(read("package.json")).name
      const problems = []
      for (const block of codeBlocks(readme).filter((b) => b.lang === "sh")) {
        block.code.split("\n").forEach((line, i) => {
          const where = `README.md:${block.line + i}`
          const npx = /^npx\s+(\S+)/.exec(line)
          if (npx && npx[1] !== pkg) problems.push(`${where} runs \`npx ${npx[1]}\`, but the package is ${pkg}. Write \`npx ${pkg}\`.`)
          if (!/^(lanscout|npx)\s/.test(line)) return
          for (const [flag] of line.replace(/#.*/, "").matchAll(/(?<=\s)--?[a-z][\w-]*/g)) {
            if (!flags.has(flag)) problems.push(`${where} uses \`${flag}\`, which the CLI's USAGE in src/cli.ts does not list. Use a flag from \`lanscout --help\`, or add it to the CLI.`)
          }
        })
      }
      return problems
    }
  },
  {
    name: "readme-device-fields",
    why: "The README's Device record is the reference users read. A field added to Device in src/domain.ts must appear there too.",
    check() {
      const domain = /export interface Device \{([\s\S]*?)\n\}/.exec(read("src/domain.ts"))?.[1] ?? ""
      const block = codeBlocks(read("README.md")).find((b) => b.code.startsWith("interface Device {"))
      if (!block) return ["README.md has no `interface Device {` block. Document the Device record."]
      const want = fieldsOf(domain)
      const have = fieldsOf(block.code)
      return [
        ...want.filter((f) => !have.includes(f)).map((f) => `README.md:${block.line} Device record lacks \`${f}\`, a field of Device in src/domain.ts. Add it with a one-line comment.`),
        ...have.filter((f) => !want.includes(f)).map((f) => `README.md:${block.line} Device record lists \`${f}\`, which Device in src/domain.ts no longer has. Remove it.`)
      ]
    }
  }
)

let failed = 0
for (const rule of rules) {
  for (const problem of rule.check()) {
    console.error(`${problem}\n  [${rule.name}] ${rule.why}`)
    failed++
  }
}
if (failed > 0) process.exit(1)
