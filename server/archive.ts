// ORVB1 archive codec shared by the page server (server.ts) and the dev
// packer (scripts/pack.ts), so the format has exactly one implementation.
// Format: ORVB1 | u32be count | { u16be nameLen, name utf8, u32be size, bytes }*

export interface ArchiveEntry {
  name: string
  data: Uint8Array
}

export function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
}

function assertSafeEntryName(name: string): void {
  if (
    name.length === 0 ||
    name.startsWith("/") ||
    name.includes("\\") ||
    name.split("/").some((segment) => segment === ".." || segment.length === 0)
  ) {
    throw new Error(`unsafe archive entry name: ${name}`)
  }
}

export function encodeArchive(entries: { name: string; data: Uint8Array }[]): Uint8Array {
  const encoder = new TextEncoder()
  const parts: Uint8Array[] = []
  let total = ARCHIVE_MAGIC.length + 4
  parts.push(encoder.encode(ARCHIVE_MAGIC))
  const count = new DataView(new ArrayBuffer(4))
  count.setUint32(0, entries.length)
  parts.push(new Uint8Array(count.buffer))
  for (const entry of entries) {
    assertSafeEntryName(entry.name)
    const nameBytes = encoder.encode(entry.name)
    if (nameBytes.length > 0xffff) throw new Error("entry name too long")
    const nameLen = new DataView(new ArrayBuffer(2))
    nameLen.setUint16(0, nameBytes.length)
    const size = new DataView(new ArrayBuffer(4))
    if (entry.data.byteLength > 0xffffffff) throw new Error("entry too large")
    size.setUint32(0, entry.data.byteLength)
    parts.push(new Uint8Array(nameLen.buffer), nameBytes, new Uint8Array(size.buffer), entry.data)
    total += 2 + nameBytes.length + 4 + entry.data.byteLength
  }
  const blob = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    blob.set(part, offset)
    offset += part.byteLength
  }
  return blob
}

const ARCHIVE_MAGIC = "ORVB1"

export function decodeArchive(bytes: Uint8Array): ArchiveEntry[] {
  const magic = new TextDecoder().decode(bytes.subarray(0, ARCHIVE_MAGIC.length))
  if (magic !== ARCHIVE_MAGIC) throw new Error("bad archive magic")
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = ARCHIVE_MAGIC.length
  const count = view.getUint32(offset)
  offset += 4
  const decoder = new TextDecoder()
  const entries: ArchiveEntry[] = []
  for (let index = 0; index < count; index += 1) {
    const nameLen = view.getUint16(offset)
    offset += 2
    const name = decoder.decode(bytes.subarray(offset, offset + nameLen))
    offset += nameLen
    assertSafeEntryName(name)
    const size = view.getUint32(offset)
    offset += 4
    if (offset + size > bytes.byteLength) throw new Error("truncated archive")
    entries.push({ name, data: bytes.subarray(offset, offset + size) })
    offset += size
  }
  if (offset !== bytes.byteLength) throw new Error("trailing archive bytes")
  return entries
}
