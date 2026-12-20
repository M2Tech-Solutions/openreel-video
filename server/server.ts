// Page server entry built on @open-bot/plugin-server (strict TypeScript,
// zero boilerplate: auth, opaque-frame CORS, /healthz, frozen OPEN_BOT_PAGE_UI
// vs live index.html bundling, WS bounds, and shutdown are enforced by the host).
//
// OpenReel Video embed: the editor ships as three aligned base64 archive
// parts (openreel-bundle-*.txt), reassembled and unpacked once under the
// plugin data dir, and served from there. All editor assets are static files
// of the upstream MIT-licensed build (see DIRECTIVE.md).
import { definePluginServer, servePlugin, HttpError } from "@open-bot/plugin-server"
import { decodeArchive, sha256Hex } from "./archive.ts"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"

export { decodeArchive, encodeArchive, sha256Hex } from "./archive.ts"

const BUNDLE_PREFIX = "openreel-bundle-"
const MARKER_NAME = "installed.json"
const EDITOR_DIR = "editor"
const ARCHIVE_VERSION = 1

// --- Bundle location (frozen installs flatten files[] beside the server) ----

interface PartFingerprint {
  name: string
  size: number
  mtimeMs: number
}

export function locateBundleParts(pluginId: string | null, dir: string = import.meta.dir): string[] {
  const id = pluginId ?? process.env.OPEN_BOT_PLUGIN_ID ?? "openreel-video"
  const frozenPrefix = `ob-plugin-${id}-${BUNDLE_PREFIX}`
  let names: string[]
  try {
    // Frozen installs stage payloads as ob-plugin-<id>-<name>; checkouts keep
    // the bare openreel-bundle-*.txt names beside the server source.
    names = readdirSync(dir).filter(
      (name) => name.endsWith(".txt") && (name.startsWith(frozenPrefix) || name.startsWith(BUNDLE_PREFIX)),
    )
  } catch {
    return []
  }
  const frozen = names.filter((name) => name.startsWith(frozenPrefix)).sort()
  const selected =
    frozen.length > 0 ? frozen : names.filter((name) => name.startsWith(BUNDLE_PREFIX)).sort()
  return selected.map((name) => join(dir, name))
}

function fingerprint(parts: string[]): PartFingerprint[] {
  return parts.map((path) => {
    const info = statSync(path)
    return { name: basename(path), size: info.size, mtimeMs: info.mtimeMs }
  })
}

function sameParts(a: PartFingerprint[], b: PartFingerprint[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) =>
      entry.name === b[index]?.name && entry.size === b[index]?.size && entry.mtimeMs === b[index]?.mtimeMs,
    )
  )
}

async function readArchive(parts: string[]): Promise<Buffer> {
  const buffers: Buffer[] = []
  for (const part of parts) {
    buffers.push(Buffer.from(await Bun.file(part).text(), "base64"))
  }
  return Buffer.concat(buffers)
}

// --- Extraction ---------------------------------------------------------------

export type ExtractResult =
  | { state: "ready"; files: number; bytes: number; sha256: string }
  | { state: "preparing" }
  | { state: "missing" }
  | { state: "error"; message: string }

interface Marker {
  version: number
  sha256: string
  files: number
  bytes: number
  parts: PartFingerprint[]
}

// One extraction at a time per data directory (tests use several).
const inflights = new Map<string, Promise<ExtractResult>>()

function readMarker(dataDir: string): Marker | null {
  try {
    const marker = JSON.parse(readFileSync(join(dataDir, MARKER_NAME), "utf8")) as Marker
    const partsOk =
      Array.isArray(marker?.parts) &&
      marker.parts.every(
        (part) =>
          !!part &&
          typeof part.name === "string" &&
          typeof part.size === "number" &&
          typeof part.mtimeMs === "number",
      )
    if (
      marker?.version === ARCHIVE_VERSION &&
      typeof marker.sha256 === "string" &&
      marker.sha256.length === 64 &&
      typeof marker.files === "number" &&
      typeof marker.bytes === "number" &&
      partsOk
    ) {
      return marker
    }
  } catch {
    // No marker yet — first run or corrupted marker.
  }
  return null
}

// A failed extraction stays cached (keyed to the bundle fingerprints) so
// /api/status reports the documented error state instead of re-reading ~71 MB
// on every poll; it clears when the bundle changes or on ?retry=1.
let lastFailure: { parts: PartFingerprint[]; result: ExtractResult } | null = null

export function clearEditorFailure(): void {
  lastFailure = null
}

// Unpack the bundle parts into <dataDir>/editor/ and record the marker. The
// inflight guard is assigned synchronously at entry so concurrent callers
// share one run.
export async function prepareEditor(
  dataDir: string,
  parts: string[],
): Promise<ExtractResult> {
  const existing = inflights.get(dataDir)
  if (existing) return existing
  const run = (async (): Promise<ExtractResult> => {
    try {
      mkdirSync(dataDir, { recursive: true })
      const archive = await readArchive(parts)
      const digest = sha256Hex(archive)
      const entries = decodeArchive(archive)
      const editorRoot = join(dataDir, EDITOR_DIR)
      rmSync(editorRoot, { recursive: true, force: true })
      mkdirSync(editorRoot, { recursive: true })
      for (const entry of entries) {
        const target = resolve(editorRoot, entry.name)
        if (target !== editorRoot && !target.startsWith(editorRoot + sep)) {
          throw new Error(`unsafe archive path: ${entry.name}`)
        }
        mkdirSync(dirname(target), { recursive: true })
        await Bun.write(target, entry.data)
      }
      const marker: Marker = {
        version: ARCHIVE_VERSION,
        sha256: digest,
        files: entries.length,
        bytes: archive.byteLength,
        parts: fingerprint(parts),
      }
      writeFileSync(join(dataDir, MARKER_NAME), JSON.stringify(marker))
      lastFailure = null
      return {
        state: "ready",
        files: entries.length,
        bytes: archive.byteLength,
        sha256: digest,
      }
    } catch (error) {
      let marks: PartFingerprint[] = []
      try {
        marks = fingerprint(parts)
      } catch {
        marks = []
      }
      const result: ExtractResult = {
        state: "error",
        message: error instanceof Error ? error.message : String(error),
      }
      if (marks.length > 0) lastFailure = { parts: marks, result }
      return result
    } finally {
      inflights.delete(dataDir)
    }
  })()
  inflights.set(dataDir, run)
  return run
}

// Synchronous status for the /api/status route: the warm path answers from the
// marker (matched against each part's size + mtime, so a changed bundle
// re-extracts) without re-reading ~71 MB of payload; a cached failure reports
// the documented error state until the bundle changes or a retry clears it;
// otherwise it starts the extraction and reports "preparing" until the next
// poll sees it done.
export function editorStatus(dataDir: string, parts: string[]): ExtractResult {
  if (parts.length === 0) return { state: "missing" }
  let current: PartFingerprint[]
  try {
    current = fingerprint(parts)
  } catch {
    return { state: "missing" }
  }
  if (lastFailure && sameParts(lastFailure.parts, current)) return lastFailure.result
  const marker = readMarker(dataDir)
  if (marker && sameParts(marker.parts ?? [], current) && existsSync(join(dataDir, EDITOR_DIR))) {
    return { state: "ready", files: marker.files, bytes: marker.bytes, sha256: marker.sha256 }
  }
  if (inflights.has(dataDir)) return { state: "preparing" }
  void prepareEditor(dataDir, parts)
  return { state: "preparing" }
}

// --- Static serving -----------------------------------------------------------

const MIME_BY_EXT: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json",
  map: "application/json",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  webm: "video/webm",
  mp4: "video/mp4",
  txt: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
  onnx: "application/octet-stream",
  bin: "application/octet-stream",
}

function mimeFor(filePath: string): string {
  const dot = filePath.lastIndexOf(".")
  if (dot < 0) return "application/octet-stream"
  return MIME_BY_EXT[filePath.slice(dot + 1).toLowerCase()] ?? "application/octet-stream"
}

export function serveFromEditor(
  dataDir: string,
  relativePath: string,
  req?: Request,
): Response | null {
  if (relativePath.includes("\0")) return null
  const root = join(dataDir, EDITOR_DIR)
  const target = resolve(root, "." + (relativePath.startsWith("/") ? relativePath : `/${relativePath}`))
  if (target !== root && !target.startsWith(root + sep)) return null
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(target)
  } catch {
    return null
  }
  if (!info.isFile()) return null
  // Vite content-hashed filenames under /assets/ are safely immutable;
  // everything else revalidates against a weak size+mtime ETag (304 keeps
  // font/model re-downloads off the wire).
  const cacheControl = relativePath.startsWith("/assets/")
    ? "public, max-age=31536000, immutable"
    : "no-cache"
  const etag = `"${info.size.toString(16)}-${info.mtimeMs.toString(16)}"`
  if (req) {
    const ifNoneMatch = req.headers.get("if-none-match")
    if (ifNoneMatch && ifNoneMatch.split(",").some((tag) => tag.trim() === etag)) {
      return new Response(null, { status: 304, headers: { etag, "cache-control": cacheControl } })
    }
  }
  return new Response(Bun.file(target), {
    headers: { "content-type": mimeFor(target), "cache-control": cacheControl, etag },
  })
}

// Bare top-level names that may still be requested root-absolute somewhere
// inside the app; everything else must go through /editor/.
const ROOT_SERVED = new Set([
  "assets",
  "fonts",
  "models",
  "emoji",
  "icons",
  "workers",
  "audio-library-icons",
  "media-library-icons",
  "editor-previews",
  "effect-previews",
  "template-thumbs",
])

const AI_PROXY_PATH = "/api/ai/v1"
const DEFAULT_AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast"
// Per-boot secret for the local AI proxy: injected into the served editor
// shell (an owner-authenticated page) and required by the proxy route, so
// only the editor frame can reach the model quota. Regenerated on restart.
const AI_PROXY_TOKEN = crypto.randomUUID()

function aiTokenOk(req: Request): boolean {
  const header = req.headers.get("authorization") ?? ""
  const expected = `Bearer ${AI_PROXY_TOKEN}`
  if (header.length !== expected.length) return false
  let diff = 0
  for (let index = 0; index < expected.length; index += 1) {
    diff |= header.charCodeAt(index) ^ expected.charCodeAt(index)
  }
  return diff === 0
}

interface PluginSettings {
  cfaccountid?: string
  aimodel?: string
}

// Served into the editor shell so its bootstrap connects the assistant to the
// host's own proxy. The apiKey is the per-boot proxy token (non-secret to the
// user, never a Cloudflare credential): the proxy authenticates via the
// dashboard frame and uses the desktop's configured Cloudflare credential
// server-side.
export function buildBootstrapScript(settings: Record<string, unknown>, port: string): string {
  const model =
    typeof settings.aimodel === "string" && settings.aimodel.trim()
      ? settings.aimodel.trim()
      : DEFAULT_AI_MODEL
  const boot = {
    baseUrl: `http://localhost:${port}${AI_PROXY_PATH}`,
    model,
    apiKey: AI_PROXY_TOKEN,
  }
  return `window.OPENREEL_AI_BOOTSTRAP = ${JSON.stringify(boot)};`
}

async function serveEditorIndex(
  dataDir: string,
  relativePath: string,
  req: Request | undefined,
  readSettings: () => Record<string, unknown>,
): Promise<Response | null> {
  if (relativePath !== "/index.html") return serveFromEditor(dataDir, relativePath, req)
  const base = serveFromEditor(dataDir, relativePath, req)
  if (!base) return null
  let html: string
  try {
    html = await base.text()
  } catch {
    return base
  }
  const raw = readSettings()
  const settings = {
    cfaccountid: typeof raw.cfaccountid === "string" ? raw.cfaccountid : "",
    aimodel: typeof raw.aimodel === "string" ? raw.aimodel : "",
  }
  const port = process.env.OPEN_BOT_PAGE_PORT ?? "4759"
  const script = `<script>${buildBootstrapScript(settings, port)}</script>`
  const injected = html.includes("</head>") ? html.replace("</head>", `${script}</head>`) : html + script
  // The injected document changes with every boot (it carries the per-boot
  // proxy token): its validator must depend on the token, or a browser 304 on
  // the unchanged disk-file ETag would keep a stale token cached across
  // restarts and the AI proxy would answer 401 with no visible hint.
  const etag = `"${sha256Hex(Buffer.from(AI_PROXY_TOKEN + String(injected.length))).slice(0, 32)}"`
  if (req) {
    const ifNoneMatch = req.headers.get("if-none-match")
    if (ifNoneMatch && ifNoneMatch.split(",").some((tag) => tag.trim() === etag)) {
      return new Response(null, { status: 304, headers: { etag, "cache-control": "no-cache" } })
    }
  }
  return new Response(injected, {
    headers: { "content-type": base.headers.get("content-type") ?? "text/html; charset=utf-8", "cache-control": "no-cache", etag },
  })
}

// Local AI model proxy: the sandboxed editor (which received the per-boot
// proxy token in its shell) calls this OpenAI-compatible route; the desktop's
// configured Cloudflare Workers AI credential stays server-side. The token
// gate replaces any Origin check — an opaque frame sends `Origin: null`.
async function proxyAIChat(ctx: {
  req: Request
  signal: AbortSignal
  json<T>(maxBytes?: number): Promise<T>
  config: { read(): { settings: Record<string, unknown> } }
}): Promise<Response> {
  const body = await ctx.json<Record<string, unknown>>(2_097_152)
  const raw = ctx.config.read().settings ?? {}
  const accountId = typeof raw.cfaccountid === "string" ? raw.cfaccountid.trim() : ""
  if (!accountId) {
    throw new HttpError(500, "Set the Cloudflare account ID in the plugin settings first.")
  }
  const keyProc = Bun.spawn(["ob-api-key", "cloudflare"], { stdout: "pipe", stderr: "pipe" })
  const key = (await new Response(keyProc.stdout).text()).trim()
  await keyProc.exited
  if (!key || key.startsWith("{") || /\s/.test(key)) {
    throw new HttpError(500, "The Cloudflare provider credential is not configured on this desktop.")
  }
  const requested = typeof body.model === "string" ? body.model.trim() : ""
  const configuredModel = typeof raw.aimodel === "string" ? raw.aimodel.trim() : ""
  const payload = { ...body, model: requested || configuredModel || DEFAULT_AI_MODEL }
  const upstream = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1/chat/completions`,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(payload),
      signal: ctx.signal,
    },
  )
  const text = await upstream.text()
  return new Response(text, {
    status: upstream.status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-cache" },
  })
}

export async function handleEditorPath(
  ctx: { dataDir(): string; config: { read(): { settings: Record<string, unknown> } } },
  pathname: string,
  req?: Request,
): Promise<Response> {
  const path = pathname === "/editor" || pathname === "/editor/" ? "/editor/index.html" : pathname
  if (path === "/editor/index.html") {
    // The shell document carries the AI bootstrap injected at serve time;
    // the file on disk stays the upstream build's own bytes.
    const response = await serveEditorIndex(ctx.dataDir(), "/index.html", req, () => ctx.config.read().settings)
    if (!response) throw new HttpError(404, "editor asset not found")
    return response
  }
  if (path.startsWith("/editor/")) {
    const response = serveFromEditor(ctx.dataDir(), path.slice("/editor".length), req)
    if (response) return response
    throw new HttpError(404, "editor asset not found")
  }
  const firstSegment = path.replace(/^\/+/, "").split("/")[0] ?? ""
  if (ROOT_SERVED.has(firstSegment) || ["/manifest.json", "/favicon.svg", "/sw.js"].includes(path)) {
    const response = serveFromEditor(ctx.dataDir(), path, req)
    if (response) return response
  }
  throw new HttpError(404, "not found")
}

// --- Server -------------------------------------------------------------------

export const app = definePluginServer({
  ui: {
    routes: ["/"],
    html: () => import("./index.html"),
  },

  routes: {
    "GET /api/status": (ctx) => {
      const parts = locateBundleParts(ctx.pluginId)
      if (parts.length === 0) return Response.json({ state: "missing" })
      if (new URL(ctx.req.url).searchParams.get("retry") === "1") clearEditorFailure()
      return Response.json(editorStatus(ctx.dataDir(true), parts))
    },
    // Local AI model proxy — see proxyAIChat: gated by the per-boot proxy
    // token carried in the served editor shell (DIRECTIVE.md).
    "POST /api/ai/v1/chat/completions": {
      auth: "none",
      handler: (ctx) => {
        if (!aiTokenOk(ctx.req)) throw new HttpError(401, "ai proxy token required")
        return proxyAIChat(ctx)
      },
    },
  },

  fallback: {
    fetch(req, ctx) {
      let pathname: string
      try {
        pathname = decodeURIComponent(new URL(req.url).pathname)
      } catch {
        throw new HttpError(404, "not found")
      }
      return handleEditorPath(ctx, pathname, req)
    },
  },

  // Runs inside ob-sandbox during `ob-plugin doctor`, `ob-plugin compat-test`,
  // and automatically after open-bot framework updates. Hermetic: only
  // negative auth checks (rejected before any handler or filesystem access).
  async selfTest(t) {
    await t.check("status route requires owner auth", async () => {
      const anon = await t.fetch("/api/status")
      t.assertEqual(anon.status, 401)
      const pageOnly = await t.fetch("/api/status", { auth: "page" })
      t.assertEqual(pageOnly.status, 403)
    })
    await t.check("editor files require owner auth", async () => {
      const anon = await t.fetch("/editor/index.html")
      t.assertEqual(anon.status, 401)
      const pageOnly = await t.fetch("/editor/index.html", { auth: "page" })
      t.assertEqual(pageOnly.status, 403)
    })
    await t.check("ai proxy requires the per-boot token", async () => {
      const res = await t.fetch("/api/ai/v1/chat/completions", {
        method: "POST",
        body: "{}",
      })
      t.assertEqual(res.status, 401)
    })
  },
})

if (import.meta.main) {
  await servePlugin(app)
}
