#!/usr/bin/env node
import type { Device, Printer } from "../src/index.ts"
import { discoverDevices } from "../src/index.ts"

const args = process.argv.slice(2)
const flag = (name: string) => {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args[i + 1]
}
const subnets = args.flatMap((a, i) => (args[i - 1] === "--subnet" ? [a] : []))

const { devices, elapsedMs } = await discoverDevices({
  timeoutMs: Number(flag("--timeout") ?? 4000),
  sources: ["arp", "mdns", "ssdp", "printer"],
  ...(subnets.length > 0 ? { subnets } : {})
})

const printers = devices.filter((d): d is Device & { printer: Printer } => d.printer !== undefined)

const describe = (p: Printer): string => {
  switch (p.kind) {
    case "bambu":
      return [p.mode && `${p.mode} mode`, p.bound !== undefined && (p.bound ? "bound" : "unbound"), p.signalDbm !== undefined && `${p.signalDbm} dBm`]
        .filter(Boolean).join(", ")
    case "klipper":
      return [p.state && `klippy ${p.state}`, p.klipperVersion && `klipper ${p.klipperVersion}`].filter(Boolean).join(", ")
    case "octoprint":
      return p.port === undefined ? "" : `web :${p.port}${p.path ?? "/"}`
  }
}

const row = (d: Device & { printer: Printer }) => {
  const p = d.printer
  const make = p.kind === "bambu" ? "Bambu Lab" : p.kind === "klipper" ? p.manufacturer ?? "Klipper" : p.manufacturer ?? (p.model ? "" : "OctoPrint")
  return [
    d.ips.find((ip) => !ip.startsWith("100.")) ?? d.ips[0] ?? "",
    `${make} ${p.model ?? (p.kind === "bambu" ? p.modelCode ?? "" : "")}${p.kind === "octoprint" && p.model ? " (OctoPrint)" : ""}`.trim(),
    p.name ?? (p.kind === "bambu" ? undefined : p.hostname) ?? "",
    p.serial ?? "",
    p.firmware ?? "",
    describe(p)
  ]
}

if (args.includes("--json")) {
  process.stdout.write(`${JSON.stringify(printers.map((d) => ({ ips: d.ips, macs: d.macs, printer: d.printer })), null, 2)}\n`)
} else {
  const head = ["IP", "PRINTER", "NAME", "SERIAL", "FIRMWARE", "STATUS"]
  const rows = printers.map(row)
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)))
  for (const r of [head, ...rows]) process.stdout.write(`${r.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd()}\n`)
}
const count = (kind: Printer["kind"]) => printers.filter((d) => d.printer.kind === kind).length
const octoprint = count("octoprint")
const kinds = `${count("bambu")} Bambu Lab${octoprint > 0 ? `, ${count("klipper")} Klipper, and ${octoprint} OctoPrint` : ` and ${count("klipper")} Klipper`}`
process.stderr.write(`${kinds} printers in ${elapsedMs}ms\n`)
