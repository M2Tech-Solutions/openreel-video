// Browser code for the OpenReel Video shell. Relative fetch paths only
// ("api/status", never "/api/...") — the dashboard proxies this page under
// /api/pages/<pluginId>/ with the prefix stripped. No polling loops: one
// bounded status wait, then manual actions only.

type StatusState = "ready" | "preparing" | "missing" | "error"

interface StatusBody {
  state: StatusState
  files?: number
  bytes?: number
  message?: string
}

const MESSAGES = {
  en: {
    loading: "Loading\u2026",
    preparing: "Preparing the editor\u2026 first open only, this takes a moment.",
    ready: "Ready",
    error: "Could not prepare the editor.",
    missing: "Editor bundle is missing from this install.",
    retry: "Retry",
    reload: "Reload",
    guide: "Guide",
  },
  fr: {
    loading: "Chargement\u2026",
    preparing: "Pr\u00e9paration de l'\u00e9diteur\u2026 premi\u00e8re ouverture seulement, un instant.",
    ready: "Pr\u00eat",
    error: "Impossible de pr\u00e9parer l'\u00e9diteur.",
    missing: "L'\u00e9diteur est absent de cette installation.",
    retry: "R\u00e9essayer",
    reload: "Recharger",
    guide: "Guide",
  },
} as const

type Lang = keyof typeof MESSAGES

function detectLang(): Lang {
  try {
    const requested = new URLSearchParams(location.search).get("lang")
    if (requested === "fr" || requested === "en") return requested
    if (navigator.language?.toLowerCase().startsWith("fr")) return "fr"
  } catch {
    // Opaque frame quirks — default below.
  }
  return "en"
}

const lang = detectLang()
const text = MESSAGES[lang]

const overlay = document.getElementById("overlay") as HTMLElement | null
const overlayTitle = document.getElementById("overlay-title") as HTMLElement | null
const overlayText = document.getElementById("overlay-text") as HTMLElement | null
const overlayBox = document.getElementById("overlay-box") as HTMLElement | null
const retryButton = document.getElementById("btn-retry") as HTMLButtonElement | null
const frame = document.getElementById("editor-frame") as HTMLIFrameElement | null
const statusDot = document.getElementById("status-dot") as HTMLElement | null
const statusText = document.getElementById("status-text") as HTMLElement | null

const editorUrl = new URL("editor/index.html", document.baseURI).href

function applyStaticLabels(): void {
  document.documentElement.lang = lang
  for (const element of Array.from(document.querySelectorAll<HTMLElement>("[data-i18n]"))) {
    const key = element.dataset.i18n as keyof typeof MESSAGES.en
    const value = text[key]
    if (value) element.textContent = value
  }
  if (overlayTitle) overlayTitle.textContent = "OpenReel Video"
}

function setOverlay(kind: "shown" | "hidden"): void {
  overlay?.classList.toggle("hidden", kind === "hidden")
}

function setDot(kind: "busy" | "ok" | "bad"): void {
  statusDot?.classList.remove("busy", "ok", "bad")
  statusDot?.classList.add(kind)
}

function showOverlay(message: string, kind: "busy" | "bad", withRetry: boolean): void {
  setOverlay("shown")
  setDot(kind)
  if (statusText) statusText.textContent = kind === "busy" ? text.loading : ""
  if (overlayText) overlayText.textContent = message
  if (overlayBox) overlayBox.classList.toggle("error", kind === "bad")
  retryButton?.classList.toggle("hidden", !withRetry)
}

function markBusy(): void {
  setDot("busy")
  if (statusText) statusText.textContent = text.loading
}

// The editor frame's own load event is the source of truth for "ready" —
// never a fixed timer.
function watchFrame(): void {
  frame?.addEventListener("load", () => {
    if (!frame.getAttribute("src")) return
    setDot("ok")
    if (statusText) statusText.textContent = text.ready
  })
}

function mountEditor(): void {
  setOverlay("hidden")
  if (frame && !frame.getAttribute("src")) frame.src = editorUrl
  markBusy()
}

function reloadEditor(): void {
  if (!frame) return
  // Manual action only: re-assign with a cache-busting param; the frame's
  // load event flips the status back to ready.
  const url = new URL(editorUrl)
  url.searchParams.set("r", String(Date.now()))
  frame.src = url.href
  markBusy()
}

async function fetchStatus(statusUrl: string): Promise<StatusBody | null> {
  try {
    const response = await fetch(statusUrl, { headers: { accept: "application/json" } })
    if (!response.ok) return null
    return (await response.json()) as StatusBody
  } catch {
    return null
  }
}

const MAX_WAIT_ATTEMPTS = 12

async function waitForReady(retryFirst = false): Promise<void> {
  let delayMs = 600
  let statusUrl = retryFirst ? "api/status?retry=1" : "api/status"
  for (let attempt = 0; attempt < MAX_WAIT_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      showOverlay(text.preparing, "busy", false)
      await new Promise((resolveSleep) => setTimeout(resolveSleep, delayMs))
      delayMs = Math.min(Math.round(delayMs * 1.4), 4000)
      statusUrl = "api/status"
    }
    const status = await fetchStatus(statusUrl)
    if (!status) {
      showOverlay(text.error, "bad", true)
      return
    }
    if (status.state === "ready") {
      mountEditor()
      return
    }
    if (status.state === "missing") {
      showOverlay(text.missing, "bad", false)
      return
    }
    if (status.state === "error") {
      showOverlay(text.error, "bad", true)
      return
    }
    // state === "preparing": keep the bounded wait going.
  }
  showOverlay(text.error, "bad", true)
}

retryButton?.addEventListener("click", () => {
  showOverlay(text.loading, "busy", false)
  // Only the first attempt clears a cached server-side failure.
  void waitForReady(true)
})

document.getElementById("btn-reload")?.addEventListener("click", reloadEditor)

document.getElementById("btn-help")?.addEventListener("click", () => {
  const tours = (window as unknown as { openbot?: { tours?: { offer(id: string): void } } }).openbot
    ?.tours
  tours?.offer("openreel-tour")
})

applyStaticLabels()
watchFrame()
void waitForReady()
