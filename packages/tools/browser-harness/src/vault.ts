/**
 * Local encrypted vault (deapth's credential store; used by browser_vault and `deapth vault`).
 * Storage: <deapthHome>/vault/vault.enc (AES-256-GCM, JSON ciphertext) + <deapthHome>/vault/key (32 random bytes, 0600).
 * Design adapted from Hermes vault_store's "Secrets never enter the conversation / list returns only metadata" semantics;
 * the local key file is a degraded stand-in for Hermes's keychain (no external password-manager dependency).
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export interface VaultLogin { handle: string; kind: 'login'; label?: string; origin: string; identifier?: string; password: string; totp_secret?: string; createdAt: number }
export interface VaultCard { handle: string; kind: 'card'; label?: string; origin?: string; number: string; exp?: string; cvc?: string; holder?: string; createdAt: number }
export interface VaultAddress { handle: string; kind: 'address'; label?: string; origin?: string; name?: string; line1: string; line2?: string; city?: string; region?: string; postal?: string; country?: string; createdAt: number }
export type VaultItem = VaultLogin | VaultCard | VaultAddress

interface VaultDoc { version: 1; items: VaultItem[] }

function deapthBase(): string {
  return process.env.DEAPTH_HOME?.trim() || join(homedir(), '.deapth')
}
export function vaultDir(): string { return join(deapthBase(), 'vault') }
function keyFile(): string { return join(vaultDir(), 'key') }
function encFile(): string { return join(vaultDir(), 'vault.enc') }

function loadKey(create: boolean): Buffer | null {
  const f = keyFile()
  if (existsSync(f)) {
    try {
      const buf = Buffer.from(readFileSync(f, 'utf8').trim(), 'base64')
      if (buf.length === 32) return buf
    } catch { /* ignore */ }
  }
  if (!create) return null
  mkdirSync(vaultDir(), { recursive: true })
  const key = randomBytes(32)
  writeFileSync(f, key.toString('base64') + '\n', { encoding: 'utf8', mode: 0o600 })
  return key
}

export function loadVault(): VaultDoc {
  const f = encFile()
  if (!existsSync(f)) return { version: 1, items: [] }
  const key = loadKey(false)
  if (!key) return { version: 1, items: [] }
  try {
    const raw = JSON.parse(readFileSync(f, 'utf8')) as { iv: string; tag: string; data: string }
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(raw.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(raw.tag, 'base64'))
    const plain = Buffer.concat([decipher.update(Buffer.from(raw.data, 'base64')), decipher.final()]).toString('utf8')
    const doc = JSON.parse(plain) as VaultDoc
    return { version: 1, items: Array.isArray(doc.items) ? doc.items : [] }
  } catch {
    return { version: 1, items: [] }
  }
}

export function saveVault(doc: VaultDoc): void {
  mkdirSync(vaultDir(), { recursive: true })
  const key = loadKey(true)!
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(JSON.stringify(doc), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  writeFileSync(encFile(), JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: tag.toString('base64'), data: data.toString('base64') }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
}

export function vaultHasEncryptedFile(): boolean {
  return existsSync(encFile())
}

export function vaultItem(handle: string): VaultItem | undefined {
  return loadVault().items.find((x) => x.handle === handle)
}

export function vaultList(): Array<Record<string, unknown>> {
  return loadVault().items.map((x) => {
    if (x.kind === 'login') return { handle: x.handle, kind: 'login', label: x.label ?? '', origin: x.origin, identifier_present: Boolean(x.identifier), password_present: true, totp_present: Boolean(x.totp_secret) }
    if (x.kind === 'card') return { handle: x.handle, kind: 'card', label: x.label ?? '', holder: x.holder ?? '', exp: x.exp ?? '' }
    return { handle: x.handle, kind: 'address', label: x.label ?? '', name: x.name ?? '', city: x.city ?? '', region: x.region ?? '' }
  })
}

export type VaultInput = Omit<VaultLogin, 'createdAt'> | Omit<VaultCard, 'createdAt'> | Omit<VaultAddress, 'createdAt'>
export function vaultAdd(item: VaultInput): VaultItem {
  const doc = loadVault()
  if (doc.items.some((x) => x.handle === item.handle)) throw new Error(`vault item '${item.handle}' already exists (use a different handle)`)
  const full = { ...item, createdAt: Date.now() } as VaultItem
  doc.items.push(full)
  saveVault(doc)
  return full
}

export function vaultRemove(handle: string): boolean {
  const doc = loadVault()
  const next = doc.items.filter((x) => x.handle !== handle)
  if (next.length === doc.items.length) return false
  saveVault({ version: 1, items: next })
  return true
}

export function normalizeOrigin(url: string): string {
  try {
    const u = new URL(url)
    return `${u.protocol}//${u.host}`.toLowerCase()
  } catch {
    return ''
  }
}

/** RFC 6238 TOTP (SHA1 / 30s / 6 digits) — used by enter_code. */
export function totpCode(secret: string, nowMs = Date.now()): string {
  const clean = secret.replace(/\s+/g, '').replace(/=+$/g, '').toUpperCase()
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch)
    if (idx < 0) throw new Error('invalid base32 TOTP secret')
    bits += idx.toString(2).padStart(5, '0')
  }
  const bytes: number[] = []
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2))
  const key = Buffer.from(bytes)
  const counter = Math.floor(nowMs / 1000 / 30)
  const buf = Buffer.alloc(8)
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0)
  buf.writeUInt32BE(counter >>> 0, 4)
  const hmac = createHmac('sha1', key).update(buf).digest()
  const offset = hmac[hmac.length - 1]! & 0x0f
  const bin = ((hmac[offset]! & 0x7f) << 24) | ((hmac[offset + 1]! & 0xff) << 16) | ((hmac[offset + 2]! & 0xff) << 8) | (hmac[offset + 3]! & 0xff)
  return String(bin % 1_000_000).padStart(6, '0')
}

void dirname

/** External credential-store provider (1Password/Bitwarden/enterprise vault): the browser vault's unlock/list can delegate to it. */
export interface VaultProvider {
  id: string
  name?: string
  available?: () => boolean
  unlock?: () => Promise<unknown> | unknown
  list?: () => Promise<Array<{ handle: string; kind: string; label?: string; origin?: string }>> | Array<{ handle: string; kind: string; label?: string; origin?: string }>
}
const vaultProviders = new Map<string, VaultProvider>()
export function registerVaultProvider(provider: VaultProvider): () => void {
  const id = String(provider?.id ?? '').trim()
  if (!id) throw new Error('vault provider requires an id')
  if (vaultProviders.has(id)) throw new Error(`vault provider '${id}' is already registered`)
  vaultProviders.set(id, provider)
  return () => { if (vaultProviders.get(id) === provider) vaultProviders.delete(id) }
}
export function listVaultProviders(): VaultProvider[] { return [...vaultProviders.values()] }
export function getVaultProvider(id: string): VaultProvider | undefined { return vaultProviders.get(id) }
