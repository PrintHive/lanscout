import * as dgram from "node:dgram"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import { SourceFailed } from "../domain.ts"

const bind = (source: string, port: number) =>
  Effect.callback<dgram.Socket, SourceFailed>((resume) => {
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true })
    const onError = (err: Error) => {
      socket.close()
      resume(Effect.fail(new SourceFailed({ source, message: `bind ${port}: ${err.message}` })))
    }
    socket.once("error", onError)
    socket.bind(port, () => {
      socket.off("error", onError)
      resume(Effect.succeed(socket))
    })
  })

const release = (socket: dgram.Socket) => Effect.sync(() => socket.close())

export const bindUdp = (source: string, port: number): Effect.Effect<dgram.Socket, SourceFailed, Scope.Scope> =>
  Effect.acquireRelease(bind(source, port), release)

export const openUdp = (
  source: string,
  preferredPort: number
): Effect.Effect<dgram.Socket, SourceFailed, Scope.Scope> =>
  Effect.acquireRelease(bind(source, preferredPort).pipe(Effect.catch(() => bind(source, 0))), release)

/** The send in flight on each socket. The multicast interface is socket state, so a send waits for the one before it. */
const inFlight = new WeakMap<dgram.Socket, Promise<void>>()

export const sendVia = (socket: dgram.Socket, payload: Buffer, port: number, address: string, iface?: string) =>
  Effect.callback<void>((resume) => {
    const sent = (inFlight.get(socket) ?? Promise.resolve()).then(
      () =>
        new Promise<void>((done) => {
          try {
            if (iface) socket.setMulticastInterface(iface)
            socket.send(payload, port, address, () => done())
          } catch {
            done()
          }
        })
    )
    inFlight.set(socket, sent)
    void sent.then(() => resume(Effect.void))
  })
