#!/usr/bin/env bun
// Dev-only helper (not part of files[]): applies the OpenReel AI bootstrap
// patch to a cloned upstream repo before building the editor dist.
//
//   bun scripts/patch-editor.ts /path/to/openreel-video
//
// The patch adds apps/web/src/services/ai-bootstrap.ts and wires it into
// main.tsx. The bootstrap configures the AI assistant from
// window.OPENREEL_AI_BOOTSTRAP (injected by the page server when it serves
// the editor shell) unless the user already configured a connection in the
// current session. See DIRECTIVE.md for the agreed deviation.
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const repo = process.argv[2]
if (!repo) {
  console.error("usage: bun scripts/patch-editor.ts <repo>")
  process.exit(2)
}

const BOOTSTRAP = `import { isAIConnectionReady, useAIConnectionStore } from "../stores/ai-connection-store";

interface AIBootstrapConfig {
  baseUrl: string
  model: string
  apiKey: string
}

// The open-bot plugin serves this editor and injects window.OPENREEL_AI_BOOTSTRAP
// so the assistant connects to the host's own model proxy without user setup.
// A connection the user configured in the current session is never overridden.
export function installAIBootstrap(): void {
  const cfg = (window as { OPENREEL_AI_BOOTSTRAP?: Partial<AIBootstrapConfig> }).OPENREEL_AI_BOOTSTRAP
  if (!cfg?.baseUrl) return
  const apply = () => {
    const state = useAIConnectionStore.getState()
    if (isAIConnectionReady(state)) return
    state.configure({
      provider: "compatible",
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      apiKey: cfg.apiKey,
    })
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", apply, { once: true })
  } else {
    setTimeout(apply, 0)
  }
}
`

const servicesDir = join(repo, "apps/web/src/services")
writeFileSync(join(servicesDir, "ai-bootstrap.ts"), BOOTSTRAP)

const mainPath = join(repo, "apps/web/src/main.tsx")
let main = readFileSync(mainPath, "utf8")
if (!main.includes("ai-bootstrap")) {
  const importAnchor = 'import { followLanguageDictionary } from "@openreel/i18n/translate";'
  const callAnchor = "followLanguageDictionary();"
  if (!main.includes(importAnchor) || !main.includes(callAnchor)) {
    throw new Error("main.tsx anchors not found — upstream layout changed")
  }
  main = main.replace(
    importAnchor,
    `${importAnchor}\nimport { installAIBootstrap } from "./services/ai-bootstrap";`,
  )
  main = main.replace(callAnchor, `${callAnchor}\nvoid installAIBootstrap();`)
  writeFileSync(mainPath, main)
}

console.log(JSON.stringify({ patched: true }))
