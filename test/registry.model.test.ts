/**
 * Bounded model check of the registry, run on the real `Registry` and the watch loop's `record` step.
 *
 * The registry is owned by one fiber, so the only nondeterminism is the order in which source observations,
 * clock advances, and expiry ticks reach it. This explores every sequence of the steps in `STEPS` up to `DEPTH`
 * and checks the invariants in `violation` after each step. See `.claude/skills/verify-registry/SKILL.md`.
 */
import { describe, expect, it } from "vitest"
import type { Device, Ipv4, Mac, Network, Observation } from "../src/domain.ts"
import { record } from "../src/discover.ts"
import { Registry } from "../src/registry.ts"
import type { DeviceEvent } from "../src/registry.ts"

const ip = (s: string) => s as Ipv4

const networks: ReadonlyArray<Network> = [{ iface: "en0", kind: "lan", address: ip("192.0.2.1"), prefix: 24 }]

const STALE_AFTER_MS = 60_000
const SIGHTING_EVERY_MS = 30_000
const WAIT_MS = 35_000
const DEPTH = Number(process.env.REGISTRY_MODEL_DEPTH ?? 6)

const printer = (serial: string, address: string): Observation => ({
  _tag: "Printer",
  ip: ip(address),
  via: "printer",
  printer: { kind: "bambu", serial, modelCode: "C11" }
})

type Step =
  | { readonly name: string; readonly kind: "observe"; readonly observation: Observation }
  | { readonly name: string; readonly kind: "wait" }
  | { readonly name: string; readonly kind: "expire" }

/** Two printers that trade one DHCP address, a cache-only ARP entry, an open port, an mDNS host, and an addressless Tailscale peer. */
const STEPS: ReadonlyArray<Step> = [
  { name: "printer A heard at .41", kind: "observe", observation: printer("01S00A000000001", "192.0.2.41") },
  { name: "printer A heard at .42", kind: "observe", observation: printer("01S00A000000001", "192.0.2.42") },
  { name: "printer B heard at .41", kind: "observe", observation: printer("01S00A000000002", "192.0.2.41") },
  { name: "ARP lists .41", kind: "observe", observation: { _tag: "Arp", ip: ip("192.0.2.41"), mac: "02:00:00:00:00:41" as Mac, iface: "en0" } },
  { name: "port 80 open at .41", kind: "observe", observation: { _tag: "Tcp", ip: ip("192.0.2.41"), port: 80 } },
  { name: "mDNS host nas at .42", kind: "observe", observation: { _tag: "Mdns", ip: ip("192.0.2.42"), hostname: "nas.local", services: [] } },
  {
    name: "Tailscale peer nas with no address",
    kind: "observe",
    observation: { _tag: "Tailscale", nodeId: "n1", hostname: "nas", dnsName: "nas.tail0.ts.net", os: "linux", online: true, tailnetIps: [], routes: [] }
  },
  { name: `clock advances ${WAIT_MS / 1000} s`, kind: "wait" },
  { name: "expiry tick", kind: "expire" }
]

/** The watch loop's step for one observation: the events it sends, in order. */
const recordStep = (registry: Registry, o: Observation, now: number): ReadonlyArray<DeviceEvent> => {
  const events: Array<DeviceEvent> = []
  record(registry, o, now, (e) => void events.push(e))
  return events
}

/** What a consumer that tracks devices from events alone holds, the way `lanscout --watch` does. */
const applyEvent = (present: Map<string, Device>, e: DeviceEvent) => {
  if (e._tag === "DeviceGone") return void present.delete(e.device.id)
  if (e._tag === "DeviceUpdated") for (const id of e.formerIds) present.delete(id)
  present.set(e.device.id, e.device)
}

const withoutLastSeen = ({ lastSeenMs: _, ...rest }: Device) => rest

interface World {
  readonly present: Map<string, Device>
  /** Time of each device id's last event, for the `DeviceSeen` throttle. */
  readonly lastEventMs: Map<string, number>
  /** The printer serial each device id has reported. A record never changes serial; if one does, two printers merged. */
  readonly serials: Map<string, string>
}

/** Returns a description of the broken invariant, or undefined. */
const violation = (registry: Registry, world: World, step: Step, events: ReadonlyArray<DeviceEvent>, now: number): string | undefined => {
  for (const e of events) {
    if (e._tag === "DeviceSeen") {
      const last = world.lastEventMs.get(e.device.id)
      if (last !== undefined && now - last < SIGHTING_EVERY_MS) {
        return `DeviceSeen for ${e.device.id} came ${now - last} ms after its previous event, inside sightingEveryMs (${SIGHTING_EVERY_MS} ms)`
      }
    }
    const serial = e.device.printer?.serial
    for (const id of [e.device.id, ...(e._tag === "DeviceUpdated" ? e.formerIds : [])]) {
      const before = world.serials.get(id)
      if (serial !== undefined && before !== undefined && before !== serial) {
        return `${e._tag} for ${e.device.id} reports printer ${serial} on the record that was printer ${before}: two printers merged into one record`
      }
    }
    if (serial !== undefined) world.serials.set(e.device.id, serial)
    world.lastEventMs.set(e.device.id, now)
    if (e._tag === "DeviceUpdated") for (const id of e.formerIds) world.lastEventMs.set(id, now)
    applyEvent(world.present, e)
    const holders = new Map<Ipv4, string>()
    for (const d of world.present.values()) {
      for (const address of d.ips) {
        const other = holders.get(address)
        if (other !== undefined) return `after ${e._tag} for ${e.device.id}, a consumer sees ${other} and ${d.id} both at ${address}`
        holders.set(address, d.id)
      }
    }
  }
  const actual = registry.devices()
  if (step.kind === "observe" && step.observation._tag === "Printer" && step.observation.printer.serial !== undefined) {
    const { ip: address, printer: { serial } } = step.observation
    if (!actual.some((d) => d.printer?.serial === serial && d.ips.includes(address))) return `printer ${serial} was just heard at ${address}, but no present device with that serial lists that address`
  }
  const tracked = [...world.present.values()].map(withoutLastSeen).sort((a, b) => a.id.localeCompare(b.id))
  const truth = actual.map(withoutLastSeen).sort((a, b) => a.id.localeCompare(b.id))
  if (JSON.stringify(tracked) !== JSON.stringify(truth)) {
    return `a consumer tracking events holds ${JSON.stringify(tracked.map((d) => [d.id, d.ips]))}, but the registry holds ${JSON.stringify(truth.map((d) => [d.id, d.ips]))}`
  }
  return undefined
}

interface Counterexample {
  readonly steps: ReadonlyArray<string>
  readonly broken: string
}

/** Runs one sequence of step indexes from an empty registry. Returns the first broken invariant, if any. */
const run = (sequence: ReadonlyArray<number>): Counterexample | undefined => {
  const registry = new Registry(networks, { sightingEveryMs: SIGHTING_EVERY_MS })
  const world: World = { present: new Map(), lastEventMs: new Map(), serials: new Map() }
  let now = 0
  for (let i = 0; i < sequence.length; i++) {
    const step = STEPS[sequence[i]!]!
    let events: ReadonlyArray<DeviceEvent> = []
    try {
      if (step.kind === "wait") now += WAIT_MS
      else if (step.kind === "expire") events = registry.expire(now, STALE_AFTER_MS)
      else events = recordStep(registry, step.observation, now)
    } catch (e) {
      return { steps: sequence.slice(0, i + 1).map((s) => STEPS[s]!.name), broken: `threw ${String(e)}` }
    }
    const broken = violation(registry, world, step, events, now)
    if (broken) return { steps: sequence.slice(0, i + 1).map((s) => STEPS[s]!.name), broken }
  }
  return undefined
}

/** Every sequence of up to `depth` steps, by increasing length, so the first counterexample found is a shortest one. */
const check = (depth: number): { readonly sequences: number; readonly counterexample?: Counterexample } => {
  let sequences = 0
  for (let d = 1; d <= depth; d++) {
    const total = STEPS.length ** d
    for (let n = 0; n < total; n++) {
      const sequence: Array<number> = []
      for (let rest = n, i = 0; i < d; i++, rest = Math.floor(rest / STEPS.length)) sequence.push(rest % STEPS.length)
      sequences++
      const counterexample = run(sequence)
      if (counterexample) return { sequences, counterexample }
    }
  }
  return { sequences }
}

const explain = (c: Counterexample) => [...c.steps.map((s, i) => `${i + 1}. ${s}`), `→ ${c.broken}`].join("\n")

describe("registry model", () => {
  it(`keeps every invariant over every sequence of ${DEPTH} steps`, { timeout: 600_000 }, () => {
    const { counterexample } = check(DEPTH)
    expect(counterexample && explain(counterexample)).toBeUndefined()
  })
})
