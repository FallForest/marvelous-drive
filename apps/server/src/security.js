import {
  createCipheriv, createDecipheriv, createHash, createHmac, randomBytes,
  scrypt as scryptCallback, timingSafeEqual,
} from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { config } from './config.js'

const scrypt = promisify(scryptCallback)

/**
 * Password hashing and JWT signing.
 *
 * Hashes are `scrypt:<salt>:<hex>`: the salt is 16 random bytes and the derived
 * key 64 bytes, both hex encoded. Verification is constant time.
 */

export async function passwordHash(password) {
  const salt = randomBytes(16).toString('hex')
  const key = await scrypt(password, salt, 64)
  return `scrypt:${salt}:${key.toString('hex')}`
}

export async function passwordMatches(password, encoded) {
  const [scheme, salt, expectedHex] = String(encoded || '').split(':')
  if (scheme !== 'scrypt' || !salt || !expectedHex) return false
  const actual = await scrypt(password, salt, 64)
  const expected = Buffer.from(expectedHex, 'hex')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/** A stable secret across restarts, generated on first boot. */
function loadSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32) return process.env.JWT_SECRET
  if (existsSync(config.jwtSecretPath)) return readFileSync(config.jwtSecretPath, 'utf8').trim()
  const secret = randomBytes(32).toString('hex')
  writeFileSync(config.jwtSecretPath, secret, { mode: 0o600 })
  return secret
}

const secret = loadSecret()

const b64url = (value) => Buffer.from(value).toString('base64url')

export function signToken(claims) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const payload = b64url(JSON.stringify(claims))
  const body = `${header}.${payload}`
  const signature = createHmac('sha256', secret).update(body).digest('base64url')
  return `${body}.${signature}`
}

export function verifyToken(token) {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) return null
  const [header, payload, signature] = parts
  const expected = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url')
  const a = Buffer.from(signature)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (typeof claims.exp === 'number' && claims.exp * 1000 < Date.now()) return null
    if (!claims.sub) return null
    return claims
  } catch { return null }
}

/* ── native download tickets ─────────────────────────────────────────── */

/**
 * Short-lived, purpose-scoped tickets for `GET` attachment downloads opened by
 * native clients that cannot send an Authorization header.
 *
 * The ticket is deliberately NOT a JWT: it has two base64url segments rather
 * than three, carries no `sub`, and is signed with a key derived from the JWT
 * secret under the distinct label `md-drive-native-download`. That keeps it
 * useless as a login credential and outside the reach of `verifyToken`.
 *
 * `pdf-preview` is the one kind with a reading-length lifetime: a reader keeps
 * issuing Range requests for as long as the document is open, while a download
 * ticket only has to survive the hand-off. File and archive downloads keep the
 * short window, and every kind still has the same strict shape — the lifetime
 * is decided by the signed kind, never by the caller.
 */
const DOWNLOAD_TICKET_TTL_MS = 10 * 60 * 1000
const PREVIEW_TICKET_TTL_MS = 30 * 60 * 1000
const DOWNLOAD_TICKET_MAX_LENGTH = 4096
const DOWNLOAD_KINDS = new Set(['file', 'archive', 'pdf-preview', 'media-preview'])
const DOWNLOAD_TICKET_KEYS = ['exp', 'hash', 'id', 'kind', 'userId', 'v']
const BASE64URL_SHAPE = /^[A-Za-z0-9_-]+$/
const base64urlShape = (value) => BASE64URL_SHAPE.test(value)

const downloadKey = createHmac('sha256', secret).update('md-drive-native-download').digest()

function downloadTicketField(value, name) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw new TypeError(`signDownloadTicket: invalid ${name}`)
  }
  return value
}

export function signDownloadTicket({ userId, kind, id, hash } = {}) {
  if (!DOWNLOAD_KINDS.has(kind)) throw new TypeError('signDownloadTicket: invalid kind')
  const payload = {
    v: 1,
    userId: downloadTicketField(userId, 'userId'),
    kind,
    id: downloadTicketField(id, 'id'),
    hash: downloadTicketField(hash, 'hash'),
    exp: Date.now() + (kind === 'pdf-preview' || kind === 'media-preview' ? PREVIEW_TICKET_TTL_MS : DOWNLOAD_TICKET_TTL_MS),
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = createHmac('sha256', downloadKey).update(body).digest('base64url')
  return `${body}.${signature}`
}

export function verifyDownloadTicket(ticket) {
  try {
    if (typeof ticket !== 'string') return null
    if (ticket.length < 32 || ticket.length > DOWNLOAD_TICKET_MAX_LENGTH) return null
    const parts = ticket.split('.')
    if (parts.length !== 2) return null
    const [body, signature] = parts
    if (!base64urlShape(body) || !base64urlShape(signature)) return null

    const expected = createHmac('sha256', downloadKey).update(body).digest()
    const actual = Buffer.from(signature, 'base64url')
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null

    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
    if (Object.keys(payload).sort().join(',') !== DOWNLOAD_TICKET_KEYS.join(',')) return null
    if (payload.v !== 1) return null
    if (!DOWNLOAD_KINDS.has(payload.kind)) return null
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= Date.now()) return null
    for (const name of ['userId', 'id', 'hash']) {
      const value = payload[name]
      if (typeof value !== 'string' || value.length === 0 || value.length > 512) return null
    }
    return { userId: payload.userId, kind: payload.kind, id: payload.id, hash: payload.hash }
  } catch {
    return null
  }
}

export const randomId = () => randomBytes(16).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
export const randomToken = (bytes = 24) => randomBytes(bytes).toString('base64url')

/* ── at-rest encryption for node tokens ───────────────────────────────── */

/**
 * Encrypts a secret that the coordinator must replay later.
 *
 * A storage node's token is not a password: it must be *presented* on every
 * request, so it cannot be stored as a one-way hash. It also must not sit in
 * plaintext, because a database dump would then hand over every node's disk.
 *
 * AES-256-GCM with the JWT secret as key material, a fresh random IV per record,
 * and the tag kept alongside — the standard "encrypt a small secret at rest"
 * shape. Rotating the secret invalidates every node token, which is the correct
 * consequence: a new key means a new enrolment.
 */
const nodeKey = createHash('sha256').update('mdrive-node-token\0' + secret).digest()

export function sealSecret(plaintext) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', nodeKey, iv)
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return 'v1:' + iv.toString('base64url') + ':' + tag.toString('base64url') + ':' + encrypted.toString('base64url')
}

/** Returns the plaintext, or null when the record is absent, corrupt or from another key. */
export function openSecret(sealed) {
  try {
    const [version, ivText, tagText, bodyText] = String(sealed || '').split(':')
    if (version !== 'v1' || !ivText || !tagText || !bodyText) return null
    const decipher = createDecipheriv('aes-256-gcm', nodeKey, Buffer.from(ivText, 'base64url'))
    decipher.setAuthTag(Buffer.from(tagText, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(bodyText, 'base64url')), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}
