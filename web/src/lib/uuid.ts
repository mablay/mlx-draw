// lib/uuid.ts
//
// UUID v4 generation that also works in insecure contexts. The Vite dev
// server may be opened from another LAN machine over plain HTTP, where
// `crypto.randomUUID` is unavailable (it requires a secure context) while
// `crypto.getRandomValues` is exposed everywhere — so fall back to a
// hand-rolled v4 layout over random bytes.

export function randomUuid(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  const b6 = bytes[6] ?? 0
  const b8 = bytes[8] ?? 0
  bytes[6] = (b6 & 0x0f) | 0x40 // version 4
  bytes[8] = (b8 & 0x3f) | 0x80 // RFC 4122 variant
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
