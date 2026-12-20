// Plugin smoke test — `bun test` from the plugin root (ob-plugin doctor runs
// it automatically when *.test.ts files exist). Keep it fast and hermetic.
import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decodeArchive, encodeArchive } from "./server/archive.ts"
import {
  buildBootstrapScript,
  clearEditorFailure,
  editorStatus,
  handleEditorPath,
  locateBundleParts,
  prepareEditor,
  serveFromEditor,
} from "./server/server.ts"

const manifest = JSON.parse(
  readFileSync(new URL("./open-bot.plugin.json", import.meta.url), "utf8"),
) as {
  id?: unknown
  version?: unknown
  files?: { name: string; source: string }[]
  dashboard?: {
    pages?: { entry?: string }
    tabs?: { id?: string; kind?: string }[]
    tours?: { id?: string; source?: string; trigger?: string }[]
  }
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ob-openreel-test-"))
}

function cleanupTemp(dir: string): void {
  expect(dir.startsWith(join(tmpdir(), "ob-openreel-test-"))).toBe(true)
  rmSync(dir, { recursive: true, force: true })
}

// Split a base64 archive into aligned part files the way scripts/pack.ts does:
// every part length is a multiple of 4 (except the padded last one) so each
// part decodes independently.
function writeParts(dir: string, base64Text: string, partCount: number): string[] {
  const aligned = Math.floor(base64Text.length / partCount / 4) * 4
  const parts: string[] = []
  for (let index = 0; index < partCount; index += 1) {
    const start = index * aligned
    const end = index === partCount - 1 ? base64Text.length : start + aligned
    const suffix =
      String.fromCharCode(97 + Math.floor(index / 26)) + String.fromCharCode(97 + (index % 26))
    const name = `openreel-bundle-${suffix}.txt`
    writeFileSync(join(dir, name), base64Text.slice(start, end))
    parts.push(join(dir, name))
  }
  return parts
}

describe("plugin smoke", () => {
  test("manifest is well-formed", () => {
    expect(manifest.id).toBeString()
    expect(manifest.version).toBeString()
  })

  test("every declared files[] source exists on disk", () => {
    for (const file of manifest.files ?? []) {
      expect(
        existsSync(new URL(`./${file.source}`, import.meta.url).pathname),
        `files[] source ${file.source} is missing from the checkout`,
      ).toBe(true)
    }
  })

  test("page server entry is a declared files[] name", () => {
    const entry = manifest.dashboard?.pages?.entry
    expect(typeof entry).toBe("string")
    expect((entry as string).length).toBeGreaterThan(0)
    expect((manifest.files ?? []).some((file) => file.name === entry)).toBe(true)
  })

  test("page server passes framework compatibility checks", async () => {
    const { verifyPluginServer } = await import("@open-bot/plugin-server")
    const { app } = await import("./server/server.ts")
    const report = await verifyPluginServer(app)
    expect(report.ok).toBe(true)
  })

  test("negative auth on status and editor paths", async () => {
    const { createPluginTestHarness } = await import("@open-bot/plugin-server")
    const { app } = await import("./server/server.ts")
    const harness = await createPluginTestHarness(app)
    try {
      expect((await harness.fetch("/api/status")).status).toBe(401)
      expect((await harness.fetch("/api/status", { auth: "page" })).status).toBe(403)
      expect((await harness.fetch("/editor/index.html")).status).toBe(401)
      expect((await harness.fetch("/editor/index.html", { auth: "page" })).status).toBe(403)
    } finally {
      await harness.close()
    }
  })
})

describe("guided tour", () => {
  const tourPath = new URL("./server/tour.json", import.meta.url).pathname
  const tour = JSON.parse(readFileSync(tourPath, "utf8")) as {
    id?: unknown
    version?: unknown
    title?: Record<string, unknown>
    steps?: {
      id?: unknown
      page?: unknown
      target?: unknown
      title?: Record<string, unknown>
      description?: Record<string, unknown>
    }[]
  }

  test("tour id, version and manifest wiring", () => {
    expect(tour.id).toBe("openreel-tour")
    expect(tour.version).toBeNumber()
    expect((tour.version as number) >= 1).toBe(true)
    const tours = manifest.dashboard?.tours ?? []
    expect(tours.some((entry) => entry.id === "openreel-tour")).toBe(true)
    expect(tours.some((entry) => entry.trigger === "first-open")).toBe(true)
  })

  test("tour is bilingual", () => {
    const title = tour.title
    expect(typeof title?.en).toBe("string")
    expect((title?.en as string).length).toBeGreaterThan(0)
    expect(typeof title?.fr).toBe("string")
    expect((title?.fr as string).length).toBeGreaterThan(0)
    for (const step of tour.steps ?? []) {
      for (const field of ["title", "description"] as const) {
        const value = step[field]
        expect(typeof value?.en).toBe("string")
        expect((value?.en as string).length).toBeGreaterThan(0)
        expect(typeof value?.fr).toBe("string")
        expect((value?.fr as string).length).toBeGreaterThan(0)
      }
    }
  })

  test("tour steps target the app tab with unique slugs and real targets", () => {
    const steps = tour.steps ?? []
    expect(steps.length).toBeGreaterThan(0)
    const ids = new Set<string>()
    const indexHtml = readFileSync(new URL("./server/index.html", import.meta.url), "utf8")
    for (const step of steps) {
      expect(typeof step.id).toBe("string")
      expect(ids.has(step.id as string)).toBe(false)
      ids.add(step.id as string)
      expect(step.page).toBe("app:editor")
      expect(typeof step.target).toBe("string")
      const pattern = new RegExp(`data-ob-tour="${step.target}"`)
      expect(indexHtml.match(pattern)?.length).toBe(1)
    }
  })
})

describe("editor archive", () => {
  test("archive round-trip preserves entries", () => {
    const entries = [
      { name: "index.html", data: new TextEncoder().encode("<html></html>") },
      { name: "assets/deep/app.js", data: new Uint8Array([1, 2, 3, 255]) },
    ]
    const decoded = decodeArchive(encodeArchive(entries))
    expect(decoded.length).toBe(2)
    expect(decoded[0]?.name).toBe("index.html")
    expect(new TextDecoder().decode(decoded[0]?.data)).toBe("<html></html>")
    expect(Array.from(decoded[1]?.data ?? [])).toEqual([1, 2, 3, 255])
  })

  test("archive rejects bad magic and unsafe names", () => {
    expect(() => decodeArchive(new Uint8Array([1, 2, 3, 4, 5]))).toThrow()
    expect(() => encodeArchive([{ name: "../escape", data: new Uint8Array(1) }])).toThrow()
    expect(() => encodeArchive([{ name: "/absolute", data: new Uint8Array(1) }])).toThrow()
    expect(() => encodeArchive([{ name: "a//b", data: new Uint8Array(1) }])).toThrow()
  })

  test("extraction unpacks once; warm status is a marker no-op", async () => {
    const dir = tempDir()
    try {
      const dataDir = join(dir, "data")
      const entries = [
        { name: "index.html", data: new TextEncoder().encode("<html>editor</html>") },
        { name: "assets/app.js", data: new Uint8Array([9, 8, 7]) },
      ]
      mkdirSync(dataDir, { recursive: true })
      const parts = writeParts(dataDir, Buffer.from(encodeArchive(entries)).toString("base64"), 3)
      const first = await prepareEditor(dataDir, parts)
      expect(first.state).toBe("ready")
      const unpacked = readFileSync(join(dataDir, "editor", "index.html"), "utf8")
      expect(unpacked).toBe("<html>editor</html>")
      // Sentinel proves the warm path does not re-extract (it would wipe it).
      writeFileSync(join(dataDir, "editor", "sentinel.txt"), "keep")
      const warm = editorStatus(dataDir, parts)
      expect(warm.state).toBe("ready")
      expect(existsSync(join(dataDir, "editor", "sentinel.txt"))).toBe(true)
    } finally {
      cleanupTemp(dir)
    }
  })

  test("serving resolves inside the editor root and blocks traversal", async () => {
    const dir = tempDir()
    try {
      const dataDir = join(dir, "data")
      const entries = [
        { name: "assets/app.js", data: new Uint8Array([1]) },
        { name: "assets/index-AbCdEf.js", data: new Uint8Array([2]) },
      ]
      mkdirSync(dataDir, { recursive: true })
      const parts = writeParts(dataDir, Buffer.from(encodeArchive(entries)).toString("base64"), 2)
      await prepareEditor(dataDir, parts)
      const ok = serveFromEditor(dataDir, "/assets/app.js")
      expect(ok?.status).toBe(200)
      expect(ok?.headers.get("content-type")).toContain("javascript")
      const hashed = serveFromEditor(dataDir, "/assets/index-AbCdEf.js")
      expect(hashed?.headers.get("cache-control")).toContain("immutable")
      expect(serveFromEditor(dataDir, "/assets/missing.js")).toBe(null)
      expect(serveFromEditor(dataDir, "/../outside.js")).toBe(null)
    } finally {
      cleanupTemp(dir)
    }
  })

  test("editor path routing serves the shell, bare roots, and 404s the rest", async () => {
    const dir = tempDir()
    try {
      const dataDir = join(dir, "data")
      const entries = [
        { name: "index.html", data: new TextEncoder().encode("<html>editor</html>") },
        { name: "assets/app.js", data: new Uint8Array([1]) },
        { name: "manifest.json", data: new TextEncoder().encode("{}") },
      ]
      mkdirSync(dataDir, { recursive: true })
      const parts = writeParts(dataDir, Buffer.from(encodeArchive(entries)).toString("base64"), 3)
      await prepareEditor(dataDir, parts)
      // Minimal stub cast to the route context shape (config is sync in the
      // framework; the AI bootstrap only reads settings).
      const ctx = {
        dataDir: () => dataDir,
        config: { read: () => ({ settings: { cfaccountid: "", aimodel: "" } }) },
      } as unknown as Parameters<typeof handleEditorPath>[0]
      expect((await handleEditorPath(ctx, "/editor")).status).toBe(200)
      expect((await handleEditorPath(ctx, "/editor/")).status).toBe(200)
      expect((await handleEditorPath(ctx, "/editor/assets/app.js")).status).toBe(200)
      expect((await handleEditorPath(ctx, "/assets/app.js")).status).toBe(200)
      expect((await handleEditorPath(ctx, "/manifest.json")).status).toBe(200)
      await expect(handleEditorPath(ctx, "/nope.txt")).rejects.toThrow()
      await expect(handleEditorPath(ctx, "/editor/../../outside.js")).rejects.toThrow()
      await expect(handleEditorPath(ctx, "/secret/../editor/index.html")).rejects.toThrow()
    } finally {
      cleanupTemp(dir)
    }
  })

  test("bootstrap script carries the localhost proxy config", () => {
    const script = buildBootstrapScript({ aimodel: "@cf/x/y" }, "4759")
    expect(script).toContain("OPENREEL_AI_BOOTSTRAP")
    expect(script).toContain("http://localhost:4759/api/ai/v1")
    expect(script).toContain("@cf/x/y")
    const fallback = buildBootstrapScript({}, "80")
    expect(fallback).toContain("http://localhost:80/api/ai/v1")
  })

  test("ai proxy requires the per-boot token before anything else", async () => {
    const { createPluginTestHarness } = await import("@open-bot/plugin-server")
    const { app } = await import("./server/server.ts")
    const harness = await createPluginTestHarness(app)
    try {
      const anonymous = await harness.fetch("/api/ai/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      })
      expect(anonymous.status).toBe(401)
      const forged = await harness.fetch("/api/ai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer not-the-token", "content-type": "application/json" },
        body: "{}",
      })
      expect(forged.status).toBe(401)
    } finally {
      await harness.close()
    }
  })

  test("the real checkout ships the declared bundle parts", () => {
    const parts = locateBundleParts("openreel-video")
    expect(parts.length).toBe(3)
    for (const part of parts) expect(existsSync(part)).toBe(true)
  })

  test("locateBundleParts resolves frozen staged names beside the server", () => {
    const dir = tempDir()
    try {
      for (const suffix of ["aa", "ab", "ac"]) {
        writeFileSync(join(dir, `ob-plugin-openreel-video-openreel-bundle-${suffix}.txt`), "x")
      }
      // An unrelated plugin's payload must not leak into the selection.
      writeFileSync(join(dir, "ob-plugin-other-plugin-openreel-bundle-zz.txt"), "x")
      const parts = locateBundleParts("openreel-video", dir)
      expect(parts.length).toBe(3)
      expect(parts[0]?.endsWith("bundle-aa.txt")).toBe(true)
      // Each plugin id resolves only its own parts.
      expect(locateBundleParts("other-plugin", dir).length).toBe(1)
    } finally {
      cleanupTemp(dir)
    }
  })

  test("a failed extraction is cached as an error until the bundle changes", async () => {
    const dir = tempDir()
    try {
      const dataDir = join(dir, "data")
      mkdirSync(dataDir, { recursive: true })
      const bad = writeParts(dataDir, Buffer.from([1, 2, 3]).toString("base64"), 2)
      const failed = await prepareEditor(dataDir, bad)
      expect(failed.state).toBe("error")
      expect(editorStatus(dataDir, bad).state).toBe("error")
      // New fingerprints (fixed bundle) invalidate the cached failure.
      const good = writeParts(
        dataDir,
        Buffer.from(encodeArchive([{ name: "index.html", data: new Uint8Array([1]) }])).toString(
          "base64",
        ),
        3,
      )
      const second = await prepareEditor(dataDir, good)
      expect(second.state).toBe("ready")
      expect(editorStatus(dataDir, good).state).toBe("ready")
    } finally {
      cleanupTemp(dir)
    }
  })

  test("editorStatus reports missing without parts; retry clears a cached failure", async () => {
    const dir = tempDir()
    try {
      expect(editorStatus(dir, []).state).toBe("missing")
      const dataDir = join(dir, "data")
      mkdirSync(dataDir, { recursive: true })
      const bad = writeParts(dataDir, Buffer.from([1, 2, 3]).toString("base64"), 2)
      const failed = await prepareEditor(dataDir, bad)
      expect(failed.state).toBe("error")
      expect(editorStatus(dataDir, bad).state).toBe("error")
      clearEditorFailure()
      // Without the cached failure the status kicks a fresh extraction.
      expect(editorStatus(dataDir, bad).state).toBe("preparing")
    } finally {
      cleanupTemp(dir)
    }
  })

  test("serving honors If-None-Match with 304", async () => {
    const dir = tempDir()
    try {
      const dataDir = join(dir, "data")
      const entries = [{ name: "assets/app.js", data: new Uint8Array([1]) }]
      mkdirSync(dataDir, { recursive: true })
      const parts = writeParts(dataDir, Buffer.from(encodeArchive(entries)).toString("base64"), 1)
      await prepareEditor(dataDir, parts)
      const first = serveFromEditor(dataDir, "/assets/app.js")
      expect(first?.status).toBe(200)
      const etag = first?.headers.get("etag") ?? ""
      expect(etag.length).toBeGreaterThan(0)
      const conditional = new Request("http://editor.local/assets/app.js", {
        headers: { "if-none-match": etag },
      })
      const second = serveFromEditor(dataDir, "/assets/app.js", conditional)
      expect(second?.status).toBe(304)
    } finally {
      cleanupTemp(dir)
    }
  })
})
