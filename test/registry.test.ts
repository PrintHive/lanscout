import { describe, expect, it } from "vitest"
import type { Device, Iface, Ipv4, Mac, Network, Observation } from "../src/domain.ts"
import { ConfigError, resolveConfig } from "../src/config.ts"
import { Registry } from "../src/registry.ts"

const ip = (s: string) => s as Ipv4
const mac = (s: string) => s as Mac

const networks: ReadonlyArray<Network> = [
  { iface: "en0" as Iface, kind: "lan", address: ip("192.168.0.126"), prefix: 24 },
  { iface: "en1" as Iface, kind: "lan", address: ip("192.168.50.3"), prefix: 24 },
  { iface: "utun4" as Iface, kind: "tailnet", address: ip("100.64.0.2"), prefix: 32 }
]

const run = (observations: ReadonlyArray<Observation>) => {
  const registry = new Registry(networks)
  observations.forEach((o, i) => registry.add(o, 1000 + i))
  return registry.devices()
}

describe("Registry", () => {
  it("merges ARP, mDNS, and TCP observations of one IP into one device", () => {
    const [device, ...rest] = run([
      { _tag: "Arp", ip: ip("192.168.0.40"), mac: mac("02:00:00:00:00:40"), iface: "en0" as Iface },
      { _tag: "Mdns", ip: ip("192.168.0.40"), hostname: "brwf8.local.", services: ["_ipp._tcp"] },
      { _tag: "Tcp", ip: ip("192.168.0.40"), port: 631 }
    ])
    expect(rest).toEqual([])
    expect(device).toMatchObject({
      id: "mac:02:00:00:00:00:40",
      ips: ["192.168.0.40"],
      hostnames: ["brwf8.local"],
      services: ["_ipp._tcp"],
      openPorts: [631],
      networks: ["en0"],
      sources: ["arp", "mdns", "tcp"],
      firstSeenMs: 1000,
      lastSeenMs: 1002
    })
  })

  it("keeps unrelated IPs as separate devices, sorted numerically", () => {
    const devices = run([
      { _tag: "Tcp", ip: ip("192.168.0.100"), port: 80 },
      { _tag: "Tcp", ip: ip("192.168.0.9"), port: 80 }
    ])
    expect(devices.map((d) => d.ips)).toEqual([["192.168.0.9"], ["192.168.0.100"]])
  })

  it("collapses one device seen on two bands with two MACs and two IPs once its hostname links them", () => {
    const devices = run([
      { _tag: "Arp", ip: ip("192.168.0.53"), mac: mac("02:00:00:00:00:53"), iface: "en0" as Iface },
      { _tag: "Arp", ip: ip("192.168.50.53"), mac: mac("06:00:00:00:00:53"), iface: "en1" as Iface },
      { _tag: "Mdns", ip: ip("192.168.0.53"), hostname: "Alexs-iMac.local", services: [] },
      { _tag: "Mdns", ip: ip("192.168.50.53"), hostname: "alexs-imac.local", services: ["_airplay._tcp"] }
    ])
    expect(devices).toHaveLength(1)
    expect(devices[0]).toMatchObject({
      ips: ["192.168.0.53", "192.168.50.53"],
      macs: ["02:00:00:00:00:53", "06:00:00:00:00:53"],
      networks: ["en0", "en1"]
    })
  })

  it("links a tailnet peer to its LAN presence through the direct endpoint", () => {
    const devices = run([
      { _tag: "Arp", ip: ip("192.168.0.53"), mac: mac("02:00:00:00:00:53"), iface: "en0" as Iface },
      {
        _tag: "Tailscale",
        nodeId: "n1",
        hostname: "studio",
        dnsName: "studio.tail1.ts.net",
        os: "macOS",
        online: true,
        tailnetIps: [ip("100.64.0.10")],
        directIp: ip("192.168.0.53"),
        routes: []
      }
    ])
    expect(devices).toHaveLength(1)
    expect(devices[0]).toMatchObject({
      id: "ts:n1",
      ips: ["100.64.0.10", "192.168.0.53"],
      networks: ["en0", "tailnet"],
      sources: ["arp", "tailscale"],
      tailscale: { dnsName: "studio.tail1.ts.net", online: true }
    })
  })

  it("links SSDP responses from two IPs by their UPnP UUID", () => {
    const devices = run([
      { _tag: "Ssdp", ip: ip("192.168.0.1"), usn: "uuid:ABC-1::upnp:rootdevice" },
      { _tag: "Ssdp", ip: ip("192.168.50.1"), usn: "uuid:abc-1::urn:schemas-upnp-org:device:InternetGatewayDevice:1" }
    ])
    expect(devices.map((d) => d.ips)).toEqual([["192.168.0.1", "192.168.50.1"]])
  })
})

describe("Registry identity guards", () => {
  it("does not merge strangers that share a generic hostname", () => {
    const devices = run([
      { _tag: "Mdns", ip: ip("192.168.0.20"), hostname: "localhost.local", services: [] },
      { _tag: "Mdns", ip: ip("192.168.0.21"), hostname: "localhost.local", services: [] }
    ])
    expect(devices).toHaveLength(2)
  })
})

describe("Registry events", () => {
  const arp40: Observation = { _tag: "Arp", ip: ip("192.168.0.40"), mac: mac("02:00:00:00:00:40"), iface: "en0" as Iface }

  it("reports a first sighting as added and stays quiet on a re-sighting that changes nothing", () => {
    const registry = new Registry(networks)
    expect(registry.add(arp40, 1000).at(-1)?._tag).toBe("DeviceAdded")
    expect(registry.add(arp40, 5000)).toEqual([])
    expect(registry.devices()[0]?.lastSeenMs).toBe(5000)
  })

  it("names the id a device had before an identifier upgraded it", () => {
    const registry = new Registry(networks)
    registry.add({ _tag: "Tcp", ip: ip("192.168.0.40"), port: 631 }, 1000)
    expect(registry.add(arp40, 1001)).toMatchObject([{
      _tag: "DeviceUpdated",
      device: { id: "mac:02:00:00:00:00:40" },
      formerIds: ["ip:192.168.0.40"]
    }])
  })

  it("reports a device gone once it is stale, drops it from devices, and adds it again when it returns", () => {
    const registry = new Registry(networks)
    registry.add(arp40, 1000)
    expect(registry.expire(2000, 5000)).toEqual([])
    expect(registry.expire(6000, 5000).map((e) => [e._tag, e.device.id])).toEqual([["DeviceGone", "mac:02:00:00:00:00:40"]])
    expect(registry.expire(7000, 5000)).toEqual([])
    expect(registry.devices()).toEqual([])
    expect(registry.add(arp40, 8000).at(-1)?._tag).toBe("DeviceAdded")
    expect(registry.devices()).toHaveLength(1)
  })

  it("lets a caller track the devices present from events alone, through upgrades and merges", () => {
    const registry = new Registry(networks)
    const present = new Map<string, Device>()
    const observations: ReadonlyArray<Observation> = [
      { _tag: "Tcp", ip: ip("192.168.0.20"), port: 22 },
      { _tag: "Mdns", ip: ip("192.168.0.20"), hostname: "laptop.local", services: [] },
      { _tag: "Tcp", ip: ip("192.168.50.20"), port: 22 },
      { _tag: "Arp", ip: ip("192.168.50.20"), mac: mac("02:00:00:00:50:20"), iface: "en1" as Iface },
      { _tag: "Mdns", ip: ip("192.168.50.20"), hostname: "laptop.local", services: ["_ssh._tcp"] },
      { _tag: "Arp", ip: ip("192.168.0.20"), mac: mac("02:00:00:00:00:20"), iface: "en0" as Iface },
      arp40
    ]
    observations.forEach((o, i) => {
      for (const e of registry.add(o, 1000 + i)) {
        if (e._tag === "DeviceUpdated") for (const id of e.formerIds) present.delete(id)
        present.set(e.device.id, e.device)
      }
    })
    expect([...present.values()].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      [...registry.devices()].sort((a, b) => a.id.localeCompare(b.id))
    )
    expect(present.size).toBe(2)
  })
})

describe("Registry liveness", () => {
  const arp: Observation = { _tag: "Arp", ip: ip("192.168.0.30"), mac: mac("02:00:00:00:00:30"), iface: "en0" as Iface }
  const port: Observation = { _tag: "Tcp", ip: ip("192.168.0.30"), port: 62078 }

  it("lets a stale ARP entry keep a device with no open port present", () => {
    const registry = new Registry(networks)
    registry.add(arp, 0)
    registry.add(arp, 9000)
    expect(registry.expire(10_000, 5000)).toEqual([])
  })

  it("reports a device with an open port gone when only ARP still lists it", () => {
    const registry = new Registry(networks)
    registry.add(arp, 0)
    registry.add(port, 0)
    registry.add(arp, 9000)
    expect(registry.expire(10_000, 5000).map((e) => e._tag)).toEqual(["DeviceGone"])
  })

  it("keeps a device present, without an event, when it answers a liveness check", () => {
    const registry = new Registry(networks)
    registry.add(port, 0)
    expect(registry.add({ _tag: "Alive", ip: ip("192.168.0.30") }, 9000)).toEqual([])
    expect(registry.expire(10_000, 5000)).toEqual([])
  })

  it("asks for one check per quiet interval to a known open port", () => {
    const registry = new Registry(networks)
    registry.add(arp, 0)
    registry.add(port, 0)
    expect(registry.due(1000, 2000)).toEqual([])
    expect(registry.due(2000, 2000)).toEqual([{ ip: "192.168.0.30", port: 62078 }])
    expect(registry.due(3000, 2000)).toEqual([])
    expect(registry.due(4000, 2000)).toHaveLength(1)
    registry.add({ _tag: "Alive", ip: ip("192.168.0.30") }, 4500)
    expect(registry.due(6000, 2000)).toEqual([])
  })
})

describe("Registry address moves", () => {
  const printerAt = (address: string): Observation => ({
    _tag: "Printer",
    ip: ip(address),
    via: "ssdp",
    printer: { kind: "bambu", serial: "01S00A000000001", modelCode: "C11" }
  })
  const arpAt = (address: string): Observation => ({ _tag: "Arp", ip: ip(address), mac: mac("02:00:00:00:00:41"), iface: "en0" as Iface })
  const portAt = (address: string): Observation => ({ _tag: "Tcp", ip: ip(address), port: 8883 })

  it("reports the new address as current as soon as a printer is heard there", () => {
    const registry = new Registry(networks)
    registry.add(printerAt("192.0.2.41"), 1000)
    expect(registry.add(printerAt("192.0.2.42"), 2000).map((e) => [e._tag, e.device.ip, e.device.ips])).toEqual([
      ["DeviceUpdated", "192.0.2.42", ["192.0.2.41", "192.0.2.42"]]
    ])
  })

  it("keeps the new address current while the ARP cache still lists the old one", () => {
    const registry = new Registry(networks)
    registry.add(arpAt("192.0.2.41"), 1000)
    registry.add(printerAt("192.0.2.41"), 1000)
    registry.add(printerAt("192.0.2.42"), 2000)
    registry.add(arpAt("192.0.2.41"), 3000)
    expect(registry.devices().map((d) => d.ip)).toEqual(["192.0.2.42"])
  })

  it("drops the old address once it goes stale, with one DeviceUpdated, and keeps the device", () => {
    const registry = new Registry(networks)
    registry.add(portAt("192.0.2.41"), 0)
    registry.add(printerAt("192.0.2.41"), 0)
    registry.add(printerAt("192.0.2.42"), 4000)
    registry.add(arpAt("192.0.2.41"), 5500)
    const events = registry.expire(6000, 5000)
    expect(events.map((e) => [e._tag, e.device.ip, e.device.ips])).toEqual([["DeviceUpdated", "192.0.2.42", ["192.0.2.42"]]])
    expect(registry.expire(6500, 5000)).toEqual([])
  })

  it("sends liveness checks to the current address, not the first one seen", () => {
    const registry = new Registry(networks)
    registry.add(printerAt("192.0.2.41"), 0)
    registry.add(portAt("192.0.2.41"), 0)
    registry.add(printerAt("192.0.2.42"), 100)
    expect(registry.due(5000, 2000)).toEqual([{ ip: "192.0.2.42", port: 8883 }])
  })

  it("treats the old address as new once it is dropped, so the next printer there is its own device", () => {
    const registry = new Registry(networks)
    registry.add(printerAt("192.0.2.41"), 0)
    registry.add(portAt("192.0.2.41"), 0)
    registry.add(printerAt("192.0.2.42"), 4000)
    registry.expire(6000, 5000)
    const other: Observation = { _tag: "Printer", ip: ip("192.0.2.41"), via: "ssdp", printer: { kind: "bambu", serial: "01S00A000000002", modelCode: "C11" } }
    expect(registry.add(other, 6100).at(-1)?._tag).toBe("DeviceAdded")
    expect(registry.devices().map((d) => [d.ip, d.printer?.serial])).toEqual([
      ["192.0.2.41", "01S00A000000002"],
      ["192.0.2.42", "01S00A000000001"]
    ])
    expect(registry.add(printerAt("192.0.2.42"), 6200)).toEqual([])
  })

  it("keeps one current address for a device heard at two, and prefers the LAN address over the tailnet", () => {
    const registry = new Registry(networks)
    const lan: Observation = { _tag: "Mdns", ip: ip("192.0.2.43"), hostname: "studio.local", services: [] }
    const tailnet: Observation = { _tag: "Mdns", ip: ip("100.64.0.43"), hostname: "studio.local", services: [] }
    registry.add(lan, 0)
    registry.add(tailnet, 1000)
    expect(registry.add(lan, 2000)).toEqual([])
    expect(registry.add(tailnet, 3000)).toEqual([])
    expect(registry.devices().map((d) => d.ip)).toEqual(["192.0.2.43"])
  })

  it("ignores a Tailscale peer with no address that names a printer gone after losing its only address", () => {
    const registry = new Registry(networks)
    const other: Observation = { _tag: "Printer", ip: ip("192.0.2.41"), via: "ssdp", printer: { kind: "bambu", serial: "01S00A000000002", modelCode: "C11" } }
    const peer: Observation = { _tag: "Tailscale", nodeId: "n1", hostname: "studio", dnsName: "studio.example.ts.net", os: "linux", online: false, tailnetIps: [], routes: [] }
    registry.add(printerAt("192.0.2.41"), 0)
    registry.add({ _tag: "Mdns", ip: ip("192.0.2.41"), hostname: "studio.local", services: [] }, 0)
    registry.add(other, 100)
    expect(registry.add(peer, 200)).toEqual([])
    expect(registry.devices().map((d) => d.id)).toEqual(["sn:01S00A000000002"])
    expect(registry.add(printerAt("192.0.2.46"), 300).map((e) => [e._tag, e.device.id, e.device.ips, e.device.tailscale?.nodeId])).toEqual([
      ["DeviceAdded", "ts:n1", ["192.0.2.46"], "n1"]
    ])
  })

  it("does not bring back a gone device for a Tailscale peer with no address", () => {
    const registry = new Registry(networks)
    const peer: Observation = { _tag: "Tailscale", nodeId: "n1", hostname: "studio", dnsName: "studio.example.ts.net", os: "linux", online: false, tailnetIps: [], routes: [] }
    registry.add({ _tag: "Mdns", ip: ip("192.0.2.43"), hostname: "studio.local", services: [] }, 0)
    expect(registry.expire(10_000, 5000).map((e) => e._tag)).toEqual(["DeviceGone"])
    expect(registry.add(peer, 11_000)).toEqual([])
    expect(registry.devices()).toEqual([])
  })

  it("reports a live device that a Tailscale peer with no address joins to a gone one", () => {
    const registry = new Registry(networks)
    registry.add({ _tag: "Tailscale", nodeId: "n1", hostname: "lab", dnsName: "lab.example.ts.net", os: "linux", online: true, tailnetIps: [ip("100.64.0.5")], routes: [] }, 0)
    registry.expire(10_000, 5000)
    registry.add({ _tag: "Mdns", ip: ip("192.0.2.43"), hostname: "studio.local", services: [] }, 10_000)
    const renamed: Observation = { _tag: "Tailscale", nodeId: "n1", hostname: "studio", dnsName: "studio.example.ts.net", os: "linux", online: false, tailnetIps: [], routes: [] }
    expect(registry.add(renamed, 11_000).map((e) => [e._tag, e.device.id])).toEqual([["DeviceUpdated", "ts:n1"]])
    expect(registry.devices().map((d) => d.id)).toEqual(["ts:n1"])
  })

  it("ignores a Tailscale peer with no address until another source finds the device", () => {
    const registry = new Registry(networks)
    const peer: Observation = { _tag: "Tailscale", nodeId: "n1", hostname: "studio", dnsName: "studio.example.ts.net", os: "macOS", online: false, tailnetIps: [], routes: [] }
    expect(registry.add(peer, 0)).toEqual([])
    expect(registry.devices()).toEqual([])
    registry.add({ _tag: "Mdns", ip: ip("192.0.2.44"), hostname: "studio.local", services: [] }, 1000)
    expect(registry.add(peer, 2000).at(-1)?.device.tailscale?.nodeId).toBe("n1")
  })

  it("reports a live printer that loses its address to another printer", () => {
    const registry = new Registry(networks)
    const other: Observation = { _tag: "Printer", ip: ip("192.0.2.41"), via: "ssdp", printer: { kind: "bambu", serial: "01S00A000000002", modelCode: "C11" } }
    registry.add(printerAt("192.0.2.41"), 0)
    registry.add(printerAt("192.0.2.46"), 100)
    expect(registry.add(other, 200).map((e) => [e._tag, e.device.id, e.device.ips])).toEqual([
      ["DeviceUpdated", "sn:01S00A000000001", ["192.0.2.46"]],
      ["DeviceAdded", "sn:01S00A000000002", ["192.0.2.41"]]
    ])
    const solo = new Registry(networks)
    solo.add(printerAt("192.0.2.41"), 0)
    expect(solo.add(other, 200).map((e) => [e._tag, e.device.id, e.device.ips])).toEqual([
      ["DeviceGone", "sn:01S00A000000001", ["192.0.2.41"]],
      ["DeviceAdded", "sn:01S00A000000002", ["192.0.2.41"]]
    ])
    expect(solo.devices().map((d) => d.id)).toEqual(["sn:01S00A000000002"])
  })

  it("keeps a printer with no serial apart from a printer of another kind that held its address", () => {
    const octoprint: Observation = { _tag: "Printer", ip: ip("192.0.2.41"), via: "mdns", printer: { kind: "octoprint", name: "Workshop" } }
    const registry = new Registry(networks)
    registry.add(printerAt("192.0.2.41"), 0)
    registry.expire(70_000, 60_000)
    expect(registry.add(octoprint, 80_000).map((e) => [e._tag, e.device.id, e.device.printer?.kind, e.device.hostnames])).toEqual([
      ["DeviceAdded", "ip:192.0.2.41", "octoprint", ["Workshop"]]
    ])
    expect(registry.devices().map((d) => [d.id, d.printer?.kind])).toEqual([["ip:192.0.2.41", "octoprint"]])

    const reverse = new Registry(networks)
    reverse.add(octoprint, 0)
    expect(reverse.add(printerAt("192.0.2.41"), 100).map((e) => [e._tag, e.device.id, e.device.hostnames])).toEqual([
      ["DeviceGone", "ip:192.0.2.41", ["Workshop"]],
      ["DeviceAdded", "sn:01S00A000000001", []]
    ])
    expect(reverse.devices().map((d) => [d.id, d.printer?.kind])).toEqual([["sn:01S00A000000001", "bambu"]])
  })

  it("leaves a printer's address alone when the printer that would take it is dropped for linking two printer kinds", () => {
    const registry = new Registry(networks)
    const octoprint: Observation = { _tag: "Printer", ip: ip("192.0.2.41"), via: "mdns", printer: { kind: "octoprint", name: "Workshop" } }
    const klipper: Observation = { _tag: "Printer", ip: ip("192.0.2.50"), via: "mdns", printer: { kind: "klipper", serial: "01S00A000000001" } }
    registry.add(octoprint, 0)
    registry.add(klipper, 0)
    expect(registry.add(printerAt("192.0.2.41"), 100)).toEqual([])
    expect(registry.devices().map((d) => [d.id, d.ip, d.printer?.kind])).toEqual([
      ["ip:192.0.2.41", "192.0.2.41", "octoprint"],
      ["sn:01S00A000000001", "192.0.2.50", "klipper"]
    ])
  })
})

describe("DeviceSeen", () => {
  const announce: Observation = { _tag: "Ssdp", ip: ip("192.0.2.10"), usn: "uuid:test-1::upnp:rootdevice" }
  const tags = (registry: Registry, sightings: ReadonlyArray<readonly [Observation, number]>) =>
    sightings.map(([o, now]) => {
      const event = registry.add(o, now).at(-1)
      return event && [event._tag, event.device.lastSeenMs]
    })

  it("sends nothing for a sighting that changes nothing, by default", () => {
    expect(tags(new Registry(networks), [[announce, 0], [announce, 1000], [announce, 60_000]])).toEqual([
      ["DeviceAdded", 0],
      undefined,
      undefined
    ])
  })

  it("reports repeat sightings at most once per sightingEveryMs per device", () => {
    const other: Observation = { _tag: "Ssdp", ip: ip("192.0.2.11"), usn: "uuid:test-2::upnp:rootdevice" }
    const registry = new Registry(networks, { sightingEveryMs: 30_000 })
    expect(tags(registry, [[announce, 0], [other, 20_000], [announce, 1000], [announce, 30_000], [other, 30_000], [announce, 31_000], [other, 50_000], [announce, 60_000]])).toEqual([
      ["DeviceAdded", 0],
      ["DeviceAdded", 20_000],
      undefined,
      ["DeviceSeen", 30_000],
      undefined,
      undefined,
      ["DeviceSeen", 50_000],
      ["DeviceSeen", 60_000]
    ])
  })

  it("restarts the interval after any event that already carried lastSeenMs", () => {
    const changed: Observation = { _tag: "Mdns", ip: ip("192.0.2.10"), hostname: "printer.local", services: [] }
    const registry = new Registry(networks, { sightingEveryMs: 30_000 })
    expect(tags(registry, [[announce, 0], [changed, 20_000], [announce, 30_000], [announce, 50_000]])).toEqual([
      ["DeviceAdded", 0],
      ["DeviceUpdated", 20_000],
      undefined,
      ["DeviceSeen", 50_000]
    ])
  })

  it("rejects a sightingEveryMs that is not a positive integer", () => {
    expect(() => resolveConfig({ sightingEveryMs: 0 }, networks)).toThrow(ConfigError)
  })
})
