import { describe, expect, it } from "vitest"
import type { Iface, Ipv4, Mac, Network } from "../src/domain.ts"
import { printerFromCertificate } from "../src/printers/bambu.ts"
import { klipperFromMoonraker } from "../src/printers/klipper.ts"
import { octoprintFromMdns } from "../src/printers/octoprint.ts"
import type { DnsRecord } from "../src/sources/dns.ts"
import { decodeMessage } from "../src/sources/dns.ts"
import { observationsFromMessage } from "../src/sources/mdns.ts"
import { Registry } from "../src/registry.ts"
import { parseSsdp } from "../src/sources/ssdp.ts"

const ip = (s: string) => s as Ipv4

const notify = (fields: Record<string, string>) =>
  ["NOTIFY * HTTP/1.1", "HOST: 239.255.255.250:1990", "Server: UPnP/1.0", ...Object.entries(fields).map(([k, v]) => `${k}: ${v}`), "", ""].join("\r\n")

const p1s = {
  Location: "192.168.0.120",
  NT: "urn:bambulab-com:device:3dprinter:1",
  USN: "01P00A000000001",
  "DevModel.bambu.com": "C12",
  "DevName.bambu.com": "🦊Bramble",
  "DevSignal.bambu.com": "-76",
  "DevConnect.bambu.com": "lan",
  "DevBind.bambu.com": "free",
  "Devseclink.bambu.com": "secure",
  "DevVersion.bambu.com": "01.09.01.00"
}

describe("Bambu Lab SSDP", () => {
  it("turns a NOTIFY into a printer with model, name, firmware, mode, binding, and signal", () => {
    expect(parseSsdp(notify(p1s), ip("192.168.0.120"))).toEqual({
      _tag: "Printer",
      ip: "192.168.0.120",
      via: "ssdp",
      printer: {
        kind: "bambu",
        model: "P1S",
        modelCode: "C12",
        serial: "01P00A000000001",
        name: "🦊Bramble",
        firmware: "01.09.01.00",
        mode: "lan",
        bound: false,
        signalDbm: -76
      }
    })
  })

  it("reads an M-SEARCH reply, which carries ST instead of NT, and reports cloud binding", () => {
    const reply = ["HTTP/1.1 200 OK", "ST: urn:bambulab-com:device:3dprinter:1", "USN: 0940000000000AB", "DevModel.bambu.com: O1D", "DevConnect.bambu.com: cloud", "DevBind.bambu.com: occupied", "", ""].join("\r\n")
    expect(parseSsdp(reply, ip("192.168.0.108"))).toMatchObject({
      _tag: "Printer",
      printer: { kind: "bambu", model: "H2D", mode: "cloud", bound: true }
    })
  })

  it("keeps an unknown model code instead of guessing a name", () => {
    const o = parseSsdp(notify({ ...p1s, USN: "ZZZ000000000001", "DevModel.bambu.com": "Q99" }), ip("192.168.0.9"))
    expect(o?._tag === "Printer" && o.printer).toMatchObject({ modelCode: "Q99" })
    expect(o?._tag === "Printer" && "model" in o.printer).toBe(false)
  })

  it("leaves ordinary UPnP responses as plain SSDP observations", () => {
    expect(parseSsdp("HTTP/1.1 200 OK\r\nUSN: uuid:abc::upnp:rootdevice\r\n\r\n", ip("192.168.0.1"))?._tag).toBe("Ssdp")
  })
})

describe("MQTT certificate fingerprint", () => {
  it("identifies a Bambu printer and its model from the serial in the subject CN", () => {
    expect(printerFromCertificate({
      subject: { CN: "03900A000000002" },
      issuer: { C: "CN", O: "BBL Technologies Co., Ltd", CN: "BBL CA" }
    })).toEqual({ kind: "bambu", serial: "03900A000000002", model: "A1" })
  })

  it("identifies Snapmaker's broker as a Klipper machine by manufacturer", () => {
    expect(printerFromCertificate({ subject: { CN: "mqtt-broker" }, issuer: { CN: "mqtt-broker", O: "snapmaker.com" } }))
      .toEqual({ kind: "klipper", manufacturer: "Snapmaker" })
  })

  it("ignores other TLS services on 8883", () => {
    expect(printerFromCertificate({ subject: { CN: "broker.local" }, issuer: { O: "Let's Encrypt", CN: "R11" } })).toBeUndefined()
  })
})

describe("Moonraker", () => {
  const printerInfo = { result: { state: "ready", state_message: "Printer is ready", hostname: "kiln", software_version: "1.4.1.6_20260608141446" } }

  it("reads Klipper state, hostname, and version from /printer/info", () => {
    expect(klipperFromMoonraker(printerInfo, undefined)).toEqual({
      kind: "klipper",
      state: "ready",
      hostname: "kiln",
      klipperVersion: "1.4.1.6_20260608141446"
    })
  })

  it("adds manufacturer, model, serial, and name from vendor product info", () => {
    const system = { result: { system_info: { product_info: { machine_type: "Snapmaker U1", serial_number: "SN-TEST-0001", device_name: "Juniper", firmware_version: "1.4.1" } } } }
    expect(klipperFromMoonraker(printerInfo, system)).toMatchObject({
      manufacturer: "Snapmaker",
      model: "U1",
      serial: "SN-TEST-0001",
      name: "Juniper",
      firmware: "1.4.1"
    })
  })

  it("rejects an HTTP server on 7125 that is not Moonraker", () => {
    expect(klipperFromMoonraker({ ok: true }, undefined)).toBeUndefined()
  })
})

describe("printer identity", () => {
  const networks: ReadonlyArray<Network> = [{ iface: "en0" as Iface, kind: "lan", address: ip("192.168.0.126"), prefix: 24 }]

  it("merges the SSDP announcement and the certificate of one Bambu printer by serial", () => {
    const registry = new Registry(networks)
    registry.add({ _tag: "Printer", ip: ip("192.168.0.120"), via: "printer", printer: { kind: "bambu", serial: "01P00A000000001", model: "P1S" } }, 1)
    registry.add({ _tag: "Arp", ip: ip("192.168.0.120"), mac: "02:00:00:00:01:20" as Mac, iface: "en0" as Iface }, 2)
    const ssdp = parseSsdp(notify(p1s), ip("192.168.0.120"))!
    registry.add(ssdp, 3)
    const [device, ...rest] = registry.devices()
    expect(rest).toEqual([])
    expect(device).toMatchObject({
      id: "sn:01P00A000000001",
      sources: ["arp", "printer", "ssdp"],
      printer: { kind: "bambu", model: "P1S", name: "🦊Bramble", mode: "lan", signalDbm: -76 }
    })
  })
})

describe("Bambu model table", () => {
  it("names a P2S from its model code", () => {
    const o = parseSsdp(notify({ ...p1s, USN: "22E00A000000004", "DevModel.bambu.com": "N7" }), ip("192.168.0.30"))
    expect(o?._tag === "Printer" && o.printer).toMatchObject({ model: "P2S", modelCode: "N7" })
  })

  it("names an H2C from its serial prefix when only the certificate has been seen", () => {
    expect(printerFromCertificate({ subject: { CN: "31B00A000000005" }, issuer: { CN: "BBL CA" } }))
      .toEqual({ kind: "bambu", serial: "31B00A000000005", model: "H2C" })
  })
})

/**
 * Replies from OctoPrint 2.0.2 to a `_octoprint._tcp.local` PTR query, captured off the wire. The
 * host's Tailscale address in each was replaced with 100.64.0.10. `stockReply` is a fresh install.
 * `namedReply` has an instance name, a vendor and model, and HTTP basic-auth credentials set.
 * The doubled `.local.local` is on the wire: on macOS, OctoPrint's hostname already ends in `.local`.
 */
const stockReply = Buffer.from(
  "AACEAAABAAEAAAAFCl9vY3RvcHJpbnQEX3RjcAVsb2NhbAAADAABwAwADAABAAARlAAsI09jdG9QcmludCBpbnN0YW5jZSBvbiBNYWNCb29rLVByby0yBWxvY2FswAzAMwAhAAEAAAB4ABwAAAAAE+sNTWFjQm9vay1Qcm8tMgVsb2NhbMAcwHEAAQABAAAAeAAEwKgAPcAzAC8AAQAAAHgACMAzAAQAAAAIwHEAAQABAAAAeAAEZEAACsAzABAAAQAAEZQATwZwYXRoPS8NdmVyc2lvbj0yLjAuMil1dWlkPWNjYzI1ODRlLTA0MzItNDFjOC04ZDJiLTMxN2I0ZDUxYmRhZA9tb2RlbD1PY3RvUHJpbnQ=",
  "base64"
)
const namedReply = Buffer.from(
  "AACEAAABAAEAAAAFCl9vY3RvcHJpbnQEX3RjcAVsb2NhbAAADAABwAwADAABAAARlAAmI09jdG9QcmludCBpbnN0YW5jZSAiV29ya3Nob3AgRW5kZXIiwAzAMwAhAAEAAAB4ABwAAAAAE+sNTWFjQm9vay1Qcm8tMgVsb2NhbMAcwGsAAQABAAAAeAAEZEAACsAzAC8AAQAAAHgACMAzAAQAAAAIwGsAAQABAAAAeAAEwKgAPcAzABAAAQAAEZQAcgZwYXRoPS8HdT1hZG1pbglwPWh1bnRlcjINdmVyc2lvbj0yLjAuMil1dWlkPTM4OWFmNjE5LTI2MDItNDc2OS05ZDlkLTE3ZTRlZWMwNmU2YRBtb2RlbD1FbmRlci0zIFYyD3ZlbmRvcj1DcmVhbGl0eQ==",
  "base64"
)

describe("OctoPrint mDNS", () => {
  it("identifies a stock OctoPrint install from its captured reply", () => {
    expect(octoprintFromMdns(decodeMessage(stockReply), ip("192.168.0.61"))).toEqual([{
      _tag: "Printer",
      ip: "192.168.0.61",
      via: "mdns",
      printer: {
        kind: "octoprint",
        hostname: "macbook-pro-2.local.local",
        port: 5099,
        path: "/",
        firmware: "2.0.2",
        uuid: "ccc2584e-0432-41c8-8d2b-317b4d51bdad"
      }
    }])
  })

  it("reads the instance name, vendor, and model, and drops the basic-auth credentials", () => {
    const [observation] = octoprintFromMdns(decodeMessage(namedReply), ip("192.168.0.61"))
    expect(observation).toEqual({
      _tag: "Printer",
      ip: "192.168.0.61",
      via: "mdns",
      printer: {
        kind: "octoprint",
        name: "Workshop Ender",
        hostname: "macbook-pro-2.local.local",
        port: 5099,
        path: "/",
        firmware: "2.0.2",
        uuid: "389af619-2602-4769-9d9d-17e4eec06e6a",
        manufacturer: "Creality",
        model: "Ender-3 V2"
      }
    })
    expect(JSON.stringify(observation)).not.toMatch(/admin|hunter2/)
  })

  it("places the printer at the sender, not the host's tailnet address listed first", () => {
    expect(octoprintFromMdns(decodeMessage(namedReply), ip("192.168.0.61")).map((o) => o.ip)).toEqual(["192.168.0.61"])
  })

  it("still reports the host's services alongside the printer", () => {
    expect(observationsFromMessage(decodeMessage(namedReply), ip("192.168.0.61"))).toEqual([
      { _tag: "Mdns", ip: "192.168.0.61", hostname: "macbook-pro-2.local.local", services: ["_octoprint._tcp"] }
    ])
  })

  it("ignores a query that names OctoPrint records", () => {
    const query = { ...decodeMessage(namedReply), isResponse: false }
    expect(octoprintFromMdns(query, ip("192.168.0.61"))).toEqual([])
  })

  it("ignores a PTR answer whose target is not an OctoPrint instance", () => {
    const msg = decodeMessage(namedReply)
    const stray: DnsRecord = { type: "PTR", name: "_octoprint._tcp.local", ttl: 120, target: "printer.local" }
    expect(octoprintFromMdns({ ...msg, records: [stray] }, ip("192.168.0.61"))).toEqual([])
  })

  it("keeps the first value of a repeated TXT key, as RFC 6763 section 6.4 requires", () => {
    const msg = decodeMessage(namedReply)
    const records = msg.records.map((r) => (r.type === "TXT" ? { ...r, entries: [...r.entries, "model=OctoPrint", "vendor=Other"] } : r))
    const [observation] = octoprintFromMdns({ ...msg, records }, ip("192.168.0.61"))
    expect(observation?.printer).toMatchObject({ manufacturer: "Creality", model: "Ender-3 V2" })
  })

  it("keeps an instance name that contains a line break", () => {
    const msg = decodeMessage(namedReply)
    const rename = (n: string) => n.replace("Workshop Ender", "Workshop\nEnder")
    const records = msg.records.map((r) => ({ ...r, name: rename(r.name), ...(r.type === "PTR" ? { target: rename(r.target) } : {}) }))
    expect(octoprintFromMdns({ ...msg, records }, ip("192.168.0.61")).map((o) => o.printer.name)).toEqual(["Workshop\nEnder"])
  })

  it("keeps a packet's other records when one TXT string runs past its record", () => {
    const header = [0, 0, 0x84, 0, 0, 0, 0, 2, 0, 0, 0, 0]
    const badTxt = [0, 0, 16, 0, 1, 0, 0, 0, 120, 0, 2, 5, 0x61]
    const a = [0, 0, 1, 0, 1, 0, 0, 0, 120, 0, 4, 192, 0, 2, 1]
    const msg = decodeMessage(Buffer.from([...header, ...badTxt, ...a]))
    expect(msg.records.map((r) => r.type)).toEqual(["TXT", "A"])
  })

  it("reports one printer when its records spell the instance name in different case", () => {
    const msg = decodeMessage(namedReply)
    const records = msg.records.map((r) => (r.type === "PTR" ? { ...r, target: r.target.toUpperCase() } : r))
    expect(octoprintFromMdns({ ...msg, records }, ip("192.168.0.61")).map((o) => o.printer.name)).toEqual(["Workshop Ender"])
  })
})
