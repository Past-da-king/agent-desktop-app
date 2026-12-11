/**
 * A SOCKS5 proxy that cannot reach anything, which is exactly what the PC's proxy said that morning:
 * "The proxy could not reach 192.168.1.36:7787 (code 1)". It answers the greeting and refuses every CONNECT, so a
 * test can prove what happens when the proxy path is the broken one.
 */
import { createServer, type Server, type Socket } from 'node:net'

export interface RefusingProxy {
  /** socks5://127.0.0.1:<port> */
  url: string
  /** The host:port of every CONNECT it refused, in order. */
  refused: string[]
  /** Stop listening (a proxy that is gone: connection refused). */
  close(): Promise<void>
}

export function startRefusingProxy(): Promise<RefusingProxy> {
  const refused: string[] = []
  const open = new Set<Socket>()
  const server: Server = createServer((client) => {
    open.add(client)
    client.on('error', () => undefined)
    client.on('close', () => open.delete(client))
    client.once('data', (greeting: Buffer) => {
      if (greeting[0] !== 0x05) return client.destroy()
      client.write(Buffer.from([0x05, 0x00]))
      client.once('data', (request: Buffer) => {
        const atyp = request[3]
        const name = atyp === 0x01 ? [...request.subarray(4, 8)].join('.') : request.subarray(5, 5 + (request[4] ?? 0)).toString()
        const at = atyp === 0x01 ? 8 : 5 + (request[4] ?? 0)
        refused.push(`${name}:${request.readUInt16BE(at)}`)
        // 0x05 0x01: SOCKS5, general failure (what the real proxy answered).
        client.write(Buffer.from([0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
        client.end()
      })
    })
  })
  return new Promise<RefusingProxy>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      resolve({
        url: `socks5://127.0.0.1:${port}`,
        refused,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of open) socket.destroy()
            server.close(() => done())
          }),
      })
    })
  })
}
