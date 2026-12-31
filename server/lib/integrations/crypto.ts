import crypto from 'node:crypto'

const ALGO = 'aes-256-gcm'
const IV_LENGTH = 12
const VERSION_PREFIX = 'v1:'

function deriveKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret).digest()
}

function resolveEncryptionKey(): Buffer {
  const dedicated = (process.env.INTEGRATION_ENCRYPTION_KEY || '').trim()
  if (dedicated) return deriveKey(dedicated)

  if (process.env.NODE_ENV === 'production') {
    throw new Error('[integrations] Missing INTEGRATION_ENCRYPTION_KEY in production')
  }

  const fallback = (process.env.BETTER_AUTH_SECRET || '').trim()
  if (!fallback) {
    throw new Error('[integrations] Missing INTEGRATION_ENCRYPTION_KEY or BETTER_AUTH_SECRET for credential encryption')
  }
  return deriveKey(fallback)
}

export function encryptCredentials(payload: Record<string, unknown>): string {
  const key = resolveEncryptionKey()
  const iv = crypto.randomBytes(IV_LENGTH)
  const cipher = crypto.createCipheriv(ALGO, key, iv)
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8')
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const authTag = cipher.getAuthTag()
  return `${VERSION_PREFIX}${iv.toString('base64url')}.${authTag.toString('base64url')}.${encrypted.toString('base64url')}`
}

export function decryptCredentials<T extends Record<string, unknown> = Record<string, unknown>>(encoded: string): T {
  if (!encoded.startsWith(VERSION_PREFIX)) {
    throw new Error('[integrations] Unsupported credential ciphertext format')
  }
  const rest = encoded.slice(VERSION_PREFIX.length)
  const parts = rest.split('.')
  if (parts.length !== 3) {
    throw new Error('[integrations] Malformed credential ciphertext')
  }
  const [ivB64, tagB64, dataB64] = parts as [string, string, string]
  const iv = Buffer.from(ivB64, 'base64url')
  const authTag = Buffer.from(tagB64, 'base64url')
  const encrypted = Buffer.from(dataB64, 'base64url')

  const key = resolveEncryptionKey()
  const decipher = crypto.createDecipheriv(ALGO, key, iv)
  decipher.setAuthTag(authTag)
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()])
  return JSON.parse(decrypted.toString('utf8')) as T
}
