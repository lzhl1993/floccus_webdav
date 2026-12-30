/**
 * Konode bookmark sync format.
 *
 * The Konode browser extension stores one JSON packet per device in the sync
 * folder (`konode_bookmarks_<device_id>.json`) plus a merged snapshot written
 * by the extension as `konode_mobile_sync.json`. Each packet is:
 *
 *   { version, device_id, device_label, timestamp, data_type: "bookmarks",
 *     checksum, encrypted, payload }
 *
 * where `payload` is a JSON string (optionally AES-256-GCM encrypted) holding
 * `{ tree, tombstones, ... }`. This serializer converts between that tree and
 * floccus' Folder/Bookmark model without touching any of the other formats.
 */
import { Bookmark, Folder, ItemLocation } from '../Tree'

export interface KonodeBookmark {
  id: string
  parentId: string | null
  title: string
  url?: string
  dateAdded: number
  children?: KonodeBookmark[]
  rootKind?: string
  _deleted?: boolean
}

export interface KonodeTombstone {
  url: string
  deletedAt: number
}

export interface KonodePayload {
  tree: KonodeBookmark[]
  tombstones?: KonodeTombstone[]
  [key: string]: unknown
}

export interface KonodePacket {
  version: string
  device_id: string
  device_label?: string
  timestamp: string
  data_type: string
  checksum: string
  encrypted: boolean
  payload: string
}

const ROOT_IDS: Record<string, string> = {
  bar: 'konode-bar',
  other: 'konode-other',
  mobile: 'konode-mobile',
}

function rootKindFromTitle(title: string): string | undefined {
  const t = (title || '').trim().toLowerCase()
  if (!t) return undefined
  if (/^(bookmarks bar|bookmarks toolbar|书签栏|书签工具栏|favorites bar| favourites)/.test(t)) return 'bar'
  if (/^(other bookmarks|其他书签|other favourites)/.test(t)) return 'other'
  if (/^(mobile bookmarks|mobile favourites|移动设备书签|移动书签)/.test(t)) return 'mobile'
  return undefined
}

function rootKindFromId(id: string): string | undefined {
  if (id === 'konode-bar' || id === '1' || id === 'toolbar_____') return 'bar'
  if (id === 'konode-other' || id === 'konode-menu' || id === '2' || id === 'unfiled_____' || id === 'menu________') return 'other'
  if (id === 'konode-mobile' || id === '3' || id === 'mobile______') return 'mobile'
  return undefined
}

export function extractRoots(payload: unknown): KonodeBookmark[] {
  const p = (payload ?? {}) as Partial<KonodePayload>
  const tree = Array.isArray(p.tree) ? p.tree : []
  if (
    tree.length === 1 &&
    !tree[0].url &&
    Array.isArray(tree[0].children) &&
    (tree[0].title === '' || String(tree[0].id) === '0')
  ) {
    return tree[0].children!
  }
  return tree
}

function normalizeUrl(url: string): string {
  try {
    return new URL(url).href
  } catch (e) {
    return url
  }
}

/** Convert a Konode payload into a floccus server tree. */
export function konodePayloadToFolder(payload: unknown): { tree: Folder<typeof ItemLocation.SERVER>, highestId: number } {
  const roots = extractRoots(payload)
  const root = new Folder({ id: 0, title: 'root', location: ItemLocation.SERVER })
  let nextId = 0
  const convert = (node: KonodeBookmark, parentId: string | number, isRoot = false): Folder<any> | Bookmark<any> | null => {
    if (!node || node._deleted) return null
    if (node.url) {
      const id = ++nextId
      return new Bookmark({
        id,
        parentId,
        title: node.title || '',
        url: node.url,
        tags: [],
        location: ItemLocation.SERVER,
      })
    }
    const kind = isRoot ? (node.rootKind ?? rootKindFromId(String(node.id)) ?? rootKindFromTitle(node.title || '')) : undefined
    const id = isRoot && kind ? ROOT_IDS[kind] : ++nextId
    const folder = new Folder({
      id,
      parentId,
      title: node.title || '',
      location: ItemLocation.SERVER,
    })
    for (const child of node.children || []) {
      const converted = convert(child, id)
      if (converted) folder.children.push(converted)
    }
    return folder
  }
  for (const node of roots) {
    const converted = convert(node, 0, true)
    if (converted) root.children.push(converted)
  }
  return { tree: root, highestId: nextId }
}

function collectUrls(folder: Folder<any>, out = new Set<string>()): Set<string> {
  for (const child of folder.children) {
    if (child instanceof Bookmark) {
      if (child.url) out.add(normalizeUrl(child.url))
    } else if (child instanceof Folder) {
      collectUrls(child, out)
    }
  }
  return out
}

function folderToKonodeNode(
  item: Folder<any> | Bookmark<any>,
  parentId: string | null,
  nextId: { value: number },
  rootKind?: string
): KonodeBookmark {
  if (item instanceof Bookmark) {
    const node: KonodeBookmark = {
      id: String(++nextId.value),
      parentId,
      title: item.title || '',
      url: item.url,
      dateAdded: Date.now(),
    }
    return node
  }
  const node: KonodeBookmark = {
    id: rootKind ? ROOT_IDS[rootKind] : String(++nextId.value),
    parentId,
    title: item.title || '',
    dateAdded: Date.now(),
    children: [],
  }
  if (rootKind) node.rootKind = rootKind as KonodeBookmark['rootKind']
  const childParent = node.id
  for (const child of item.children) {
    node.children!.push(folderToKonodeNode(child, childParent, nextId))
  }
  return node
}

export interface KonodePreviousState {
  urls: Set<string>
  tombstones: KonodeTombstone[]
}

/**
 * Build the Konode payload from a floccus tree. Deletions are detected by
 * comparing against the URLs of the previously read payload; URLs changed or
 * removed get a tombstone so Konode browsers propagate the deletion too.
 */
export function folderToKonodePayload(
  folder: Folder<any>,
  previous?: KonodePreviousState | null
): KonodePayload {
  const nextId = { value: 0 }
  const roots: KonodeBookmark[] = []
  const overflow: Array<Folder<any> | Bookmark<any>> = []
  const seenKinds = new Set<string>()

  for (const child of folder.children) {
    if (child instanceof Folder) {
      const kind = rootKindFromId(String(child.id)) ?? rootKindFromTitle(child.title || '')
      if (kind && !seenKinds.has(kind)) {
        seenKinds.add(kind)
        roots.push(folderToKonodeNode(child, '0', nextId, kind))
      } else {
        overflow.push(child)
      }
    } else {
      overflow.push(child)
    }
  }

  if (overflow.length) {
    let otherRoot = roots.find(r => r.rootKind === 'other')
    if (!otherRoot) {
      otherRoot = { id: ROOT_IDS.other, parentId: '0', title: 'Other bookmarks', dateAdded: Date.now(), rootKind: 'other', children: [] }
      roots.push(otherRoot)
    }
    for (const child of overflow) {
      otherRoot.children!.push(folderToKonodeNode(child, otherRoot.id, nextId))
    }
  }

  const virtualRoot: KonodeBookmark = {
    id: '0',
    parentId: null,
    title: '',
    dateAdded: 0,
    children: roots,
  }

  const now = Date.now()
  const oldTombstones = (previous?.tombstones || []).filter(t => t && typeof t.url === 'string' && typeof t.deletedAt === 'number')
  const currentUrls = collectUrls(folder)
  const tombstonesByUrl = new Map<string, KonodeTombstone>()
  for (const t of oldTombstones) {
    if (!currentUrls.has(normalizeUrl(t.url))) tombstonesByUrl.set(t.url, { url: t.url, deletedAt: t.deletedAt })
  }
  if (previous) {
    for (const url of previous.urls) {
      if (!currentUrls.has(url) && !tombstonesByUrl.has(url)) {
        tombstonesByUrl.set(url, { url, deletedAt: now })
      }
    }
  }

  return {
    tree: [virtualRoot],
    tombstones: [...tombstonesByUrl.values()],
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

async function deriveKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt.buffer as ArrayBuffer, iterations: 600000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

export async function konodeEncrypt(plaintext: string, passphrase: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveKey(passphrase, salt)
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plaintext)
  )
  const combined = new Uint8Array(16 + 12 + cipher.byteLength)
  combined.set(salt, 0)
  combined.set(iv, 16)
  combined.set(new Uint8Array(cipher), 28)
  return bytesToBase64(combined)
}

export async function konodeDecrypt(encryptedBase64: string, passphrase: string): Promise<string> {
  const combined = base64ToBytes(encryptedBase64)
  if (combined.length < 29) throw new Error('Konode payload is truncated')
  const salt = combined.slice(0, 16)
  const iv = combined.slice(16, 28)
  const ciphertext = combined.slice(28)
  const key = await deriveKey(passphrase, salt)
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext)
  return new TextDecoder().decode(plain)
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(digest)).map(b => ('00' + b.toString(16)).slice(-2)).join('')
}

export interface ParsedKonodePacket {
  payload: KonodePayload
  timestamp: string
  deviceId: string
  previous: KonodePreviousState
}

export async function parseKonodePacket(
  packet: KonodePacket,
  passphrase?: string
): Promise<ParsedKonodePacket> {
  if (!packet || typeof packet !== 'object' || packet.data_type !== 'bookmarks') {
    throw new Error('Not a Konode bookmarks packet')
  }
  let payloadStr = packet.payload
  if (packet.encrypted) {
    if (!passphrase) throw new Error('Konode packet is encrypted but no passphrase is configured')
    payloadStr = await konodeDecrypt(payloadStr, passphrase)
  }
  if (typeof payloadStr !== 'string') {
    throw new Error('Konode packet payload is not a string')
  }
  if (packet.checksum) {
    const actual = await sha256Hex(payloadStr)
    if (actual !== packet.checksum) {
      throw new Error('Konode packet checksum mismatch')
    }
  }
  const payload = JSON.parse(payloadStr) as KonodePayload
  const folder = konodePayloadToFolder(payload).tree
  const urls = collectUrls(folder)
  const tombstones = Array.isArray(payload.tombstones)
    ? payload.tombstones.filter(t => t && typeof t.url === 'string' && typeof t.deletedAt === 'number')
    : []
  return {
    payload,
    timestamp: packet.timestamp,
    deviceId: packet.device_id,
    previous: { urls, tombstones },
  }
}

export async function buildKonodePacket(
  folder: Folder<any>,
  options: {
    deviceId: string
    deviceLabel?: string
    passphrase?: string
    previous?: KonodePreviousState | null
  }
): Promise<string> {
  const payload = folderToKonodePayload(folder, options.previous)
  const payloadStr = JSON.stringify(payload)
  const checksum = await sha256Hex(payloadStr)
  const encrypted = Boolean(options.passphrase)
  const payloadOut = encrypted
    ? await konodeEncrypt(payloadStr, options.passphrase!)
    : payloadStr
  const packet: KonodePacket = {
    version: '1.0',
    device_id: options.deviceId,
    device_label: options.deviceLabel,
    timestamp: new Date().toISOString(),
    data_type: 'bookmarks',
    checksum,
    encrypted,
    payload: payloadOut,
  }
  return JSON.stringify(packet)
}
