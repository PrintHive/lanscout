import type { Ipv4, Observation, Printer } from "../domain.ts"
import { parseIpv4 } from "../domain.ts"
import type { DnsMessage } from "../sources/dns.ts"

type OctoPrint = Extract<Printer, { kind: "octoprint" }>

export const OCTOPRINT_SERVICE = "_octoprint._tcp.local"

/** OctoPrint's default `model` TXT value, which says nothing about the hardware. */
const STOCK_MODEL = "OctoPrint"

/** `OctoPrint instance "Name"` when the user named the instance; `OctoPrint instance on <hostname>` otherwise. */
const instanceName = (instance: string): string | undefined =>
  /^OctoPrint instance "(.+)"$/s.exec(instance.slice(0, -(OCTOPRINT_SERVICE.length + 1)))?.[1]

/**
 * Reads the keys OctoPrint's discovery plugin puts in its TXT record. The `u` and `p` keys,
 * HTTP basic-auth credentials, are never read.
 */
const txtFields = (entries: ReadonlyArray<string>) => {
  const txt = new Map<string, string>()
  for (const entry of entries) {
    const eq = entry.indexOf("=")
    const key = entry.slice(0, eq).toLowerCase()
    if (eq > 0 && !txt.has(key)) txt.set(key, entry.slice(eq + 1))
  }
  const model = txt.get("model")
  return {
    ...(txt.get("vendor") ? { manufacturer: txt.get("vendor")! } : {}),
    ...(model && model !== STOCK_MODEL ? { model } : {}),
    ...(txt.get("version") ? { firmware: txt.get("version")! } : {}),
    ...(txt.get("path") ? { path: txt.get("path")! } : {}),
    ...(txt.get("uuid") ? { uuid: txt.get("uuid")! } : {})
  }
}

/**
 * Turns each `_octoprint._tcp` instance in an mDNS response into a printer observation. The
 * address is the sender's when the host lists it, since a host on a tailnet also lists its
 * `100.x` address; otherwise the host's first A record, then the sender.
 */
export const octoprintFromMdns = (msg: DnsMessage, from: Ipv4): ReadonlyArray<Extract<Observation, { _tag: "Printer" }>> => {
  if (!msg.isResponse) return []
  const records = msg.records.filter((r) => r.ttl > 0)
  const suffix = `.${OCTOPRINT_SERVICE}`
  const instances = new Map<string, string>()
  const add = (name: string, owner: boolean) => {
    if (name.toLowerCase().endsWith(suffix) && (owner || !instances.has(name.toLowerCase()))) instances.set(name.toLowerCase(), name)
  }
  for (const r of records) {
    if (r.type === "PTR" && r.name.toLowerCase() === OCTOPRINT_SERVICE) add(r.target, false)
    else if (r.type === "SRV" || r.type === "TXT") add(r.name, true)
  }
  return [...instances.values()].map((instance) => {
    const owns = (r: { readonly name: string }) => r.name.toLowerCase() === instance.toLowerCase()
    const srv = records.find((r) => r.type === "SRV" && owns(r))
    const txt = records.find((r) => r.type === "TXT" && owns(r))
    const host = srv?.type === "SRV" ? srv.target : undefined
    const hostIps = host === undefined ? [] : records.flatMap((r) =>
      r.type === "A" && r.name.toLowerCase() === host.toLowerCase() ? [parseIpv4(r.address)].filter((ip) => ip !== undefined) : []
    )
    const ip = hostIps.includes(from) ? from : hostIps[0] ?? from
    const name = instanceName(instance)
    const printer: OctoPrint = {
      kind: "octoprint",
      ...(name ? { name } : {}),
      ...(host ? { hostname: host.toLowerCase() } : {}),
      ...(srv?.type === "SRV" ? { port: srv.port } : {}),
      ...(txt?.type === "TXT" ? txtFields(txt.entries) : {})
    }
    return { _tag: "Printer" as const, ip, via: "mdns" as const, printer }
  })
}
