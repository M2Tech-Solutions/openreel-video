#!/usr/bin/env bun
// Dev-only packer (not part of files[]): turns a built OpenReel web app
// directory into server/openreel-bundle-<aa..>.txt base64 archive parts.
//
//   bun scripts/pack.ts [path-to-dist]
//
// Build the dist first (see README):
//   NODE_OPTIONS=--max-old-space-size=3072 pnpm --filter @openreel/web exec \
//     vite build --base=./ --outDir dist-rel --emptyOutDir
//
// The installer extracts declared text files[] payloads with a per-file cap
// of 32 MiB, so the base64 stream is split into aligned parts (~30 M chars
// each). Part boundaries sit on 4-char base64 groups so every part decodes
// independently and the concatenated bytes equal the original archive.
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { encodeArchive } from "../server/archive.ts"

const root = process.argv[2] ?? "/tmp/opencode/openreel-video/apps/web/dist-rel"
const outDir = new URL("../server/", import.meta.url).pathname
const PART_PREFIX = "openreel-bundle-"
const MAX_PART_CHARS = 30 * 1024 * 1024
const EXCLUDED = new Set(["_headers", "_redirects"])

const files: string[] = []
function walk(dir: string, prefix: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDED.has(entry.name)) continue
    const name = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, name)
    else if (entry.isFile()) files.push(name)
  }
}
walk(root, "")
files.sort()

const entries = []
for (const name of files) {
  entries.push({ name, data: readFileSync(join(root, name)) })
}

// Remove stale single-file or previous-part payloads before writing fresh ones.
for (const name of readdirSync(outDir)) {
  if (name === "openreel-bundle.txt" || (name.startsWith(PART_PREFIX) && name.endsWith(".txt"))) {
    rmSync(join(outDir, name))
  }
}

const blob = encodeArchive(entries)
const base64 = Buffer.from(blob).toString("base64")

const partCount = Math.max(1, Math.ceil(base64.length / MAX_PART_CHARS))
const aligned = Math.floor(base64.length / partCount / 4) * 4
const written: string[] = []
for (let index = 0; index < partCount; index += 1) {
  const start = index * aligned
  const end = index === partCount - 1 ? base64.length : start + aligned
  const slice = base64.slice(start, end)
  const suffix =
    String.fromCharCode(97 + Math.floor(index / 26)) + String.fromCharCode(97 + (index % 26))
  const name = `${PART_PREFIX}${suffix}.txt`
  writeFileSync(join(outDir, name), slice)
  written.push(name)
}

const digest = new Bun.CryptoHasher("sha256").update(blob).digest("hex")
const sizes = written.map((name) => statSync(join(outDir, name)).size)
console.log(
  JSON.stringify({
    files: entries.length,
    blobBytes: blob.byteLength,
    base64Chars: base64.length,
    parts: written,
    partBytes: sizes,
    sha256: digest,
  }),
)
