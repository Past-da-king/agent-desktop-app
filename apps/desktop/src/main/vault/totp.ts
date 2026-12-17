import { createHmac } from 'node:crypto'

type Algorithm = 'SHA1' | 'SHA256' | 'SHA512'

export interface TotpConfig {
  secret: Buffer
  issuer: string
  account: string
  algorithm: Algorithm
  digits: 6 | 8
  period: number
}

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const invalid = () => new Error('Invalid or unsupported authenticator setup link.')

function decodeBase32(value: string): Buffer {
  const clean = value.toUpperCase().replace(/\s/g, '').replace(/=+$/, '')
  if (!/^[A-Z2-7]{2,1024}$/.test(clean)) throw invalid()
  let bits = 0
  let buffer = 0
  const bytes = []
  for (const char of clean) {
    buffer = (buffer << 5) | alphabet.indexOf(char)
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push((buffer >>> bits) & 255)
    }
  }
  if (bits >= 5 || (buffer & ((1 << bits) - 1)) !== 0) throw invalid()
  return Buffer.from(bytes)
}

export function parseTotp(value: string): TotpConfig {
  if (!/^otpauth:/i.test(value)) {
    return { secret: decodeBase32(value), issuer: '', account: '', algorithm: 'SHA1', digits: 6, period: 30 }
  }
  try {
    const uri = new URL(value)
    if (uri.protocol !== 'otpauth:' || uri.host !== 'totp' || uri.username || uri.password || uri.hash) throw invalid()
    const label = decodeURIComponent(uri.pathname.slice(1))
    const separator = label.indexOf(':')
    const issuer = (uri.searchParams.get('issuer') ?? (separator < 0 ? '' : label.slice(0, separator))).trim()
    const account = (separator < 0 ? label : label.slice(separator + 1)).trim()
    const algorithm = (uri.searchParams.get('algorithm') ?? 'SHA1').toUpperCase()
    const digits = Number(uri.searchParams.get('digits') ?? '6')
    const period = Number(uri.searchParams.get('period') ?? '30')
    if (algorithm !== 'SHA1' && algorithm !== 'SHA256' && algorithm !== 'SHA512') throw invalid()
    if ((digits !== 6 && digits !== 8) || !Number.isSafeInteger(period) || period < 1 || period > 86400) throw invalid()
    if (issuer.length > 200 || account.length > 500 || /[\x00-\x1f\x7f]/.test(issuer + account)) throw invalid()
    return { secret: decodeBase32(uri.searchParams.get('secret') ?? ''), issuer, account, algorithm, digits, period }
  } catch {
    // URL exceptions may contain the supplied setup link.
    throw invalid()
  }
}

export function totpAt(config: TotpConfig, now = Date.now()): { code: string; remaining_s: number } {
  const seconds = Math.floor(now / 1000)
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(seconds / config.period)))
  const digest = createHmac(config.algorithm.toLowerCase(), config.secret).update(counter).digest()
  const offset = digest[digest.length - 1]! & 15
  const code = ((digest.readUInt32BE(offset) & 0x7fffffff) % 10 ** config.digits).toString().padStart(config.digits, '0')
  return { code, remaining_s: config.period - seconds % config.period }
}

function encodeBase32(bytes: Buffer): string {
  let bits = 0
  let buffer = 0
  let encoded = ''
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      encoded += alphabet[(buffer >>> bits) & 31]
    }
  }
  if (bits > 0) encoded += alphabet[(buffer << (5 - bits)) & 31]
  return encoded
}

function protobuf(bytes: Buffer): Map<number, Array<number | Buffer>> {
  let offset = 0
  const fields = new Map<number, Array<number | Buffer>>()
  const varint = () => {
    let value = 0
    for (let shift = 0; shift <= 28 && offset < bytes.length; shift += 7) {
      const byte = bytes[offset++]!
      value += (byte & 127) * 2 ** shift
      if (byte < 128) return value
    }
    throw invalid()
  }
  while (offset < bytes.length) {
    const tag = varint()
    const field = Math.floor(tag / 8)
    const wire = tag % 8
    if (field === 0 || (wire !== 0 && wire !== 2)) throw invalid()
    let value: number | Buffer = varint()
    if (wire === 2) {
      const end = offset + value
      if (end > bytes.length) throw invalid()
      value = bytes.subarray(offset, end)
      offset = end
    }
    const previous = fields.get(field) ?? []
    previous.push(value)
    fields.set(field, previous)
  }
  return fields
}

export function totpImportLinks(input: unknown): string[] {
  try {
    if (typeof input !== 'string' || input.length > 65536) throw invalid()
    const value = input.trim()
    const uri = new URL(value)
    if (uri.protocol === 'otpauth:') {
      parseTotp(value)
      return [value]
    }
    if (uri.protocol !== 'otpauth-migration:' || uri.host !== 'offline') throw invalid()
    const data = (uri.searchParams.get('data') ?? '').replace(/ /g, '+')
    if (!/^[\w+/-]+={0,2}$/.test(data)) throw invalid()
    const payload = protobuf(Buffer.from(data, 'base64'))
    const records = payload.get(1) ?? []
    if (records.length === 0 || records.length > 100) throw invalid()
    return records.map((record) => {
      if (!Buffer.isBuffer(record)) throw invalid()
      const fields = protobuf(record)
      const secret = fields.get(1)?.[0]
      const name = fields.get(2)?.[0]
      const issuer = fields.get(3)?.[0]
      const algorithm = fields.get(4)?.[0] ?? 1
      const digits = fields.get(5)?.[0] ?? 1
      const type = fields.get(6)?.[0]
      if (!Buffer.isBuffer(secret) || !Buffer.isBuffer(name) || type !== 2) throw invalid()
      if (algorithm !== 1 && algorithm !== 2 && algorithm !== 3) throw invalid()
      if (digits !== 1 && digits !== 2) throw invalid()
      const params = new URLSearchParams({ secret: encodeBase32(secret), issuer: Buffer.isBuffer(issuer) ? issuer.toString() : '',
        algorithm: (['SHA1', 'SHA256', 'SHA512'] as const)[algorithm - 1]!, digits: digits === 1 ? '6' : '8' })
      const link = `otpauth://totp/${encodeURIComponent(name.toString())}?${params}`
      parseTotp(link)
      return link
    })
  } catch {
    throw invalid()
  }
}
