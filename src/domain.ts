import * as Schema from "effect/Schema"

export type Ipv4 = string & { readonly Ipv4: unique symbol }
export type Mac = string & { readonly Mac: unique symbol }
export type Iface = string & { readonly Iface: unique symbol }

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/

export const parseIpv4 = (raw: string): Ipv4 | undefined => (IPV4.test(raw) ? (raw as Ipv4) : undefined)

export const ipv4ToInt = (ip: Ipv4): number => {
  const [a, b, c, d] = ip.split(".").map(Number) as [number, number, number, number]
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0
}

export const intToIpv4 = (n: number): Ipv4 =>
  `${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}` as Ipv4

/** Normalizes `8c:3b:ad:1:2:3` (BSD drops leading zeros) to `8c:3b:ad:01:02:03`. */
export const parseMac = (raw: string): Mac | undefined => {
  const parts = raw.toLowerCase().split(/[:-]/)
  if (parts.length !== 6 || !parts.every((p) => /^[0-9a-f]{1,2}$/.test(p))) return undefined
  const mac = parts.map((p) => p.padStart(2, "0")).join(":")
  const first = parseInt(parts[0]!, 16)
  if (mac === "ff:ff:ff:ff:ff:ff" || mac === "00:00:00:00:00:00" || (first & 1) === 1) return undefined
  return mac as Mac
}

export type Source = "mdns" | "ssdp" | "arp" | "tcp" | "tailscale" | "printer"
export const allSources: ReadonlyArray<Source> = ["mdns", "ssdp", "arp", "tcp", "tailscale", "printer"]

export type NetworkKind = "lan" | "tailnet"

/** One local IPv4 attachment. A dual-band or mesh setup with separate SSIDs shows up as several. */
export interface Network {
  readonly iface: Iface
  readonly kind: NetworkKind
  readonly address: Ipv4
  readonly prefix: number
}

export type Printer =
  | {
    readonly kind: "bambu"
    /** Marketing name such as `P1S`, when the model code or serial prefix is known. */
    readonly model?: string
    /** Raw `DevModel.bambu.com` code such as `C12`. */
    readonly modelCode?: string
    readonly serial?: string
    readonly name?: string
    readonly firmware?: string
    /** `lan` when LAN-only mode is on; `cloud` when the printer talks to Bambu Cloud. */
    readonly mode?: "lan" | "cloud"
    /** Whether the printer is bound to a Bambu account. */
    readonly bound?: boolean
    readonly signalDbm?: number
  }
  | {
    readonly kind: "klipper"
    readonly manufacturer?: string
    readonly model?: string
    readonly serial?: string
    readonly name?: string
    readonly firmware?: string
    readonly hostname?: string
    /** Klippy state from Moonraker: `ready`, `startup`, `shutdown`, or `error`. */
    readonly state?: string
    readonly klipperVersion?: string
  }
  | {
    readonly kind: "octoprint"
    /** Set only when OctoPrint is told the hardware it runs on; the stock `OctoPrint` is dropped. */
    readonly manufacturer?: string
    readonly model?: string
    /** The instance name set in OctoPrint's appearance settings. */
    readonly name?: string
    /** OctoPrint's mDNS record carries no serial; declared so `printer.serial` reads on any kind. */
    readonly serial?: undefined
    /** OctoPrint's version. */
    readonly firmware?: string
    readonly hostname?: string
    /** The web interface's port and path prefix, so `http://<ip>:<port><path>` opens it. */
    readonly port?: number
    readonly path?: string
    /** Stable per install, and also the UPnP UUID OctoPrint announces over SSDP. */
    readonly uuid?: string
  }

export type Observation =
  | { readonly _tag: "Mdns"; readonly ip: Ipv4; readonly hostname?: string; readonly services: ReadonlyArray<string> }
  | { readonly _tag: "Ssdp"; readonly ip: Ipv4; readonly usn?: string; readonly server?: string; readonly location?: string }
  | { readonly _tag: "Arp"; readonly ip: Ipv4; readonly mac: Mac; readonly iface: Iface }
  | { readonly _tag: "Tcp"; readonly ip: Ipv4; readonly port: number }
  /** A liveness check to a known open port got an answer: a connection or a refusal. */
  | { readonly _tag: "Alive"; readonly ip: Ipv4 }
  | { readonly _tag: "Printer"; readonly ip: Ipv4; readonly via: "mdns" | "ssdp" | "printer"; readonly printer: Printer }
  | {
    readonly _tag: "Tailscale"
    readonly nodeId: string
    readonly hostname: string
    readonly dnsName: string
    readonly os: string
    readonly online: boolean
    readonly tailnetIps: ReadonlyArray<Ipv4>
    /** The peer's LAN address when the tailnet path is direct; links it to its LAN identity. */
    readonly directIp?: Ipv4
    readonly routes: ReadonlyArray<string>
  }

export class SourceFailed extends Schema.TaggedError<SourceFailed>()("SourceFailed", {
  source: Schema.String,
  message: Schema.String
}) {}

export interface TailscalePeer {
  readonly nodeId: string
  readonly dnsName: string
  readonly os: string
  readonly online: boolean
  readonly routes: ReadonlyArray<string>
}

export interface Device {
  /** Strongest identifier seen so far (`ts:`, `sn:`, `mac:`, `usn:`, `host:`, then `ip:`). Can upgrade as later observations merge in. */
  readonly id: string
  /**
   * The address the device is at now: of the addresses it was heard at by any source but ARP, the one first heard most
   * recently. After a DHCP move this is the new address at once, while the ARP cache can keep re-sighting the old one
   * for minutes. A device that stays at two addresses keeps the same one, and a LAN address always wins over a tailnet one.
   */
  readonly ip: Ipv4
  /** Every address the device is at, in address order. An address unseen for `staleAfterMs` drops out in a watch. */
  readonly ips: ReadonlyArray<Ipv4>
  readonly macs: ReadonlyArray<Mac>
  readonly hostnames: ReadonlyArray<string>
  readonly services: ReadonlyArray<string>
  readonly openPorts: ReadonlyArray<number>
  readonly networks: ReadonlyArray<string>
  readonly sources: ReadonlyArray<Source>
  readonly server?: string
  readonly location?: string
  readonly tailscale?: TailscalePeer
  readonly printer?: Printer
  readonly firstSeenMs: number
  readonly lastSeenMs: number
}

/**
 * What a scan or watch reports. `DeviceUpdated` fires only when a field changes, not on every
 * sighting. `DeviceSeen` reports a sighting that changed nothing but `lastSeenMs`, and only when the
 * watch sets `sightingEveryMs`. `formerIds` lists ids that now refer to this device: its own id before an upgrade
 * (`ip:` to `mac:`), and the ids of records it absorbed when a shared identifier linked them.
 */
export type ScanEvent =
  | { readonly _tag: "DeviceAdded"; readonly device: Device }
  | { readonly _tag: "DeviceUpdated"; readonly device: Device; readonly formerIds: ReadonlyArray<string> }
  | { readonly _tag: "DeviceGone"; readonly device: Device }
  | { readonly _tag: "DeviceSeen"; readonly device: Device }
  | SourceFailed
