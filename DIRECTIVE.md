# DIRECTIVE.md — openreel-video

## 1. Goal & User Story

Port the upstream open-source editor **OpenReel Video** (https://github.com/Augani/openreel-video, MIT, v2.0.1) into an open-bot plugin so the user can open a full browser-based video editor (CapCut-class: multi-track timeline, text, effects, color grading, MP4/WebM export) as a dashboard tab, 100% local — no cloud upload, no watermark.

User story: the user opens the **OpenReel Video** tab in the dashboard; on first open the page server reassembles the bundled editor (three aligned base64 parts, ~68 MB total → ~53 MB under the plugin data dir) and the editor boots inside the tab. All editing stays on the desktop.

## 2. Clarified Decisions & Scope

- **Self-contained payload** (user decision: they raised the open-bot plugin size limits specifically so the full build ships inside the plugin). No external hosting, no runtime download.
- **Identical build**: the shipped bytes are the upstream `apps/web` Vite production build of v2.0.1 with exactly two adaptations:
  1. built with `--base=./` (relative asset URLs) so it loads under the dashboard's authenticated frame prefix — this is the mode upstream itself ships for its desktop (Tauri) build;
  2. Cloudflare-platform files (`_headers`, `_redirects`) excluded — they are host-config, not app code.
  No app source changes; WASM modules built from the repo's own AssemblyScript sources.
- **Embedding security model (decided by design, verified in review):** the editor is third-party code and must **never** run on the dashboard origin. The nested editor iframe is `sandbox`ed **without** `allow-same-origin`, so it runs in an opaque origin and cannot touch dashboard cookies/storage/DOM. Because of this, a "pop out to a top-level window" button is **out of scope**: a top-level proxied pop-out would run third-party code on the dashboard origin (security hole), and a direct-port pop-out would only work when the browser runs on the desktop itself. If embedded-storage limits prove painful, the fix is a platform feature request (`ob-improve`), not a scope creep.
- **Storage model (user decision, clarified after the first live gate):** opaque sandboxed frames are denied IndexedDB and service workers by the platform, so the editor runs **session-only** in the tab: no browser auto-save, and the editor logs its own storage-manager failures (console error entries, including an uncaught IDB `SecurityError`) at boot. Project persistence uses the editor's **native project-file save/open**; browser auto-save would require either running third-party code on the dashboard origin (rejected) or an unauthenticated LAN origin with HTTPS/IP-stability caveats (declined by the user, who chose the safe frame). This console noise is the documented, user-accepted behavior of the identical upstream build in a secure frame; live Gate A treats these editor-origin storage logs as the expected trade-off, not a landing failure, while everything the shell controls (landing, assets, requests, loops) must stay clean.
- **AI assistant proxy (user decision: connect the editor to the desktop's own models):** the upstream assistant is BYOK-only on the web (in-memory connection, key re-entered per session) and supports OpenAI-compatible custom endpoints (absolute URL, HTTP allowed on localhost, tool-capable model). The plugin therefore:
  - ships a **build-time patch** (`scripts/patch-editor.ts`) adding `ai-bootstrap.ts` to the cloned upstream app: at boot it configures the connection from `window.OPENREEL_AI_BOOTSTRAP` unless the user configured one in the current session. This is the **agreed deviation from byte-identical dist** (user-approved for the AI feature); the patch is small, committed, and re-applied on every rebuild.
  - the page server **injects `window.OPENREEL_AI_BOOTSTRAP`** into the served editor `index.html` (serve-time injection; disk bytes untouched): `{ baseUrl: "http://localhost:<pagePort>/api/ai/v1", model: settings.aimodel, apiKey: <per-boot proxy token> }`.
  - exposes `POST /api/ai/v1/chat/completions` with `auth: "none"` + a **per-boot proxy token gate**: the server generates a random token at startup and injects it into the served editor shell; requests must carry `Authorization: Bearer <token>` (the editor bootstrap does) or get 401. This replaces any Origin check — a sandboxed opaque frame sends `Origin: null`, and a token cannot be forged by other local processes. The handler forwards the OpenAI-shaped body to the desktop's configured **Cloudflare Workers AI** endpoint (`https://api.cloudflare.com/client/v4/accounts/<cfaccountid>/ai/v1/chat/completions`) using the desktop provider credential (`ob-api-key cloudflare`, fetched per request, never cached or logged). No secret ever reaches the editor; quota is the user's own Cloudflare account.
  - `configs[]`: `cfaccountid` (Cloudflare account ID, default empty → the route answers a clear 500 until set), `aimodel` (default `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, tool-capable).
- **Out of scope:** agent-facing tools/skills/cron (the editor is a user-facing app), vault keys (the desktop provider credential is read per request through the sanctioned `ob-api-key` CLI, never copied or stored), any telemetry — editing is fully local and the AI path only talks to the user's own Cloudflare account.

## 3. Chosen Shape & Surfaces

Smallest shape that covers the ask: **app page** (`kind: "app"` dashboard tab) — the user must act (editing). The editor travels as **three aligned base64 archive parts** (`openreel-bundle-aa/ab/ac.txt`, ~23 MB each): the installer extracts declared text `files[]` payloads with a **32 MiB-per-file / 128 MiB-total cap** (`artifact_size`), so one 68 MB payload would fail install; three parts fit (≈68 MB total < 128 MiB) while staying within the 128-entry `files[]` cap. The parts decode independently (4-char-aligned boundaries) and concatenate to the exact upstream archive, unpacked at first run under `ctx.dataDir()`.

Surfaces:
- `dashboard.pages`: entry `server.ts`, ui `server/index.html`. Lazy server (default), no `alwaysOn`, no public routes, no database, no mentions, no chat actions.
- `dashboard.tabs`: one tab `editor` (`kind: "app"`, icon `🎬`, path `/`).
- `dashboard.tours`: one bilingual (`en`/`fr`) guided tour `openreel-tour`, `trigger: "first-open"`, replayable from the in-app Guide button.
- Surfaces: `dashboard.tabs` (one app tab), `dashboard.pages`, `dashboard.tours`, `dashboard.pages` route `POST /api/ai/v1/chat/completions` (auth none + per-boot token), `configs[]` (`cfaccountid`, `aimodel`). - No skills, tools, cron, hooks, personas, vault, permissions.
- `files[]`: `server.ts` (exec), `archive.ts`, `index.html`, `app.ts`, `styles.css`, `tour.json`, `openreel-bundle-aa.txt`, `openreel-bundle-ab.txt`, `openreel-bundle-ac.txt` (the packed editor, three parts).
- No skills, tools, cron, hooks, personas, vault, permissions. Two `configs[]` settings (`cfaccountid`, `aimodel`) and the local AI proxy route are part of the AI assistant surface above.

## 4. Architecture, Navigation Map & File Plan

Files (repo root `~/plugins-create/openreel-video/`):

- `server/server.ts` — `definePluginServer`: `ui.routes ["/"]`; route `GET /api/status` (owner) → `{state: "ready"|"preparing"|"missing"|"error", files?, bytes?, sha256?}` and triggers lazy extraction; `fallback` (owner) serves editor files from `<dataDir>/editor/` for paths starting `/editor/` plus bare top-level asset names (`assets`, `fonts`, `models`, `emoji`, `icons`, `workers`, `audio-library-icons`, `media-library-icons`, `editor-previews`, `effect-previews`, `template-thumbs`, `/manifest.json`, `/favicon.svg`, `/sw.js`) as belt-and-suspenders for any residual root-absolute fetch inside the app. Strict path resolution (decode → resolve → prefix check), MIME map, `cache-control: no-cache`. Exports pure helpers (`encodeArchive`, `decodeArchive`, `sha256Hex`, `locateBundleParts`, `prepareEditor`, `editorStatus`, `serveFromEditor`, `handleEditorPath`) for tests and for `scripts/pack.ts`.
- `server/index.html` — shell: top bar (status dot + status text, Reload button, Guide button) over a full-bleed stage; the nested editor iframe `#editor-frame` (`sandbox="allow-scripts allow-forms allow-popups allow-downloads allow-modals allow-pointer-lock"`, `allow="camera; microphone; display-capture; clipboard-write"`) plus an overlay (loading / preparing / error+Retry) stacked above it.
- `server/app.ts` — i18n (`en`/`fr` from `?lang=` then `navigator.language`), single status fetch with **bounded** backoff retries (max 12, ~30 s) while extraction runs, then mounts the iframe (`new URL("editor/index.html", document.baseURI)` — computed, never literal), manual Retry on error, Reload re-mounts the iframe, Guide button calls `window.openbot?.tours?.offer("openreel-tour")` feature-checked. No polling loops, no auto-reload, no storage reads without try/catch.
- `server/styles.css` — dashboard-theme convention (light default, dark override, `--ob-*` mapping), top bar + zero-overflow flex layout, mobile ≤ 640 px rules.
- `server/tour.json` — tour (below).
- `server/openreel-bundle-aa.txt` / `-ab.txt` / `-ac.txt` — the editor as a base64 `ORVB1` archive split into three aligned parts (concatenated bytes = the upstream build archive), produced by `scripts/pack.ts`.
- `server/archive.ts` — the ORVB1 codec (encode/decode/sha256), the single format implementation shared by `server.ts` and `scripts/pack.ts`.
- `scripts/pack.ts` — dev-only packer (not in `files[]`); regenerates the three parts and prints `{files, blobBytes, base64Chars, parts, partBytes, sha256}`.
- `smoke.test.ts` — manifest checks, tour checks, archive round-trip + extraction/serve unit tests (temp dirs), zero-port `verifyPluginServer`, negative auth checks; ephemeral-port test only with fresh temp `DATA_DIR`/tokens.
- Root `tsconfig.json` stays out of `files[]`.

Navigation map: single view. Tab opens `/` → shell (top bar + editor stage). No routes, no sub-views, no back links; all navigation is client-side state (overlay ⇄ editor). Every visible control is wired (Reload, Guide, Retry).

Data storage: `<dataDir>/editor/` (unpacked app) + `<dataDir>/installed.json` marker `{version, sha256, files, bytes, parts: [{name, size, mtimeMs}]}`; re-extract (delete + unpack) when the marker's part fingerprints no longer match the bundle parts on disk. `/api/status` answers `ready` from the marker without re-reading the payload, and reports `preparing` while an extraction runs. Serving: `assets/*` (Vite content-hashed filenames) is sent `immutable`; every other editor file is `no-cache`. No other state. The editor's own project data lives in the browser storage of the sandboxed frame (platform-managed).

## 5. User Experience, Responsiveness & States

- Copy: friendly, bilingual (`en`/`fr`), plain words. Statuses: "Preparing the editor… (first open only)" → "Ready"; error shows a calm message + Retry.
- First open: overlay shows preparing status while ~71 MB unpacks (seconds); editor then boots in-frame (it loads its own assets, shows its own welcome screen).
- Light/dark: dashboard theme convention; both schemes inspected during testing.
- Desktop: full-bleed stage, top bar 44 px. **Narrow panes (user-requested fix)**: the editor frame keeps a minimum width of 820 px and the stage scrolls it horizontally — the upstream welcome screen overlaps its format cards/CTA below ~750 px, and dist bytes stay unmodified. Mobile 390×844 and split-pane ~400 px: top bar wraps, buttons keep ≥ 40 px touch height, zero horizontal overflow of the page itself (the stage scrolls internally), all controls reachable.
- Loop safety: one status fetch + bounded retries; Reload/Retry are manual; iframe never reloads itself; server never redirects.

## 6. Guided Tour Plan (required for `kind: "app"`)

- `id`: `openreel-tour`; manifest `dashboard.tours[0].title`: `"English · Français"`; `trigger: "first-open"`; replay via the Guide button (`window.openbot?.tours?.offer`, feature-checked).
- Steps (page `app:editor`, one action each, bilingual `{en, fr}` `title`/`description`, stable `data-ob-tour` targets, unique step `id`s per `parseTour`):
  1. `editor-stage` → target `editor.frame`: the editor lives here; everything runs locally; secure frame means no browser auto-save — save/reopen projects via the editor's native project files.
  2. `reload` → target `editor.reload`: reload restarts a fresh session; save your project file first.
  3. `guide` → target `editor.help`: replay this tour anytime.
- No demo data, no write steps (the editor's own state is not touched by the tour).
- Tests: `smoke.test.ts` asserts `id`, `version >= 1`, bilingual titles/descriptions, `page: "app:editor"`, unique step `id`s, and that every target matches exactly one `data-ob-tour` element in `index.html`.

## 7. Verification & Live Landing Plan

1. Unit: archive round-trip; `decodeArchive` rejects bad magic and unsafe names; `prepareEditor` unpacks a synthetic bundle into a temp dir, a failed extraction is cached as the documented error state until the bundle changes or a retry clears it; `editorStatus` warm path is a marker no-op (sentinel survives) and reports `missing` without parts; `serveFromEditor` serves/404s correctly, blocks `..` traversal, and answers 304 on matching `If-None-Match`.
2. Zero-port: `verifyPluginServer(app)` + selfTest (auth negatives only — hermetic, no FS reads); harness 401/403 on `/api/status` and `/editor/index.html`.
3. `ob-sandbox run --copy -- tsc --noEmit -p tsconfig.json` and `bun test`; `ob-plugin compat-test`; `ob-plugin test`; `ob-plugin validate` (budget: 9 payload files — six small sources within the 250 k/500 k review windows; the three bundle parts are far past the windows by design, which the raised platform limits allow as `unreviewed` with static/manifest review — user accepted this trade-off); `ob-plugin doctor` (remote repo checks may fail until pushed).
4. Live gates via `ob-plugin dev` (council-approved revision): Gate A clean landing + 3–5 s settle, zero shell-caused console errors / failed loads / escaped requests / loop warnings (first-open extraction must settle before judging; the editor's own storage-manager logs inside the sandboxed frame are the documented trade-off above); Gate B every control clicked, reload-settle, negative auth/language/theme probes with calm degradation; Gate C desktop + mobile 390×844 + split-pane 400×800 overflow checks with light/dark captures inspected; Gate D every `data-ob-tour` target exactly one visible element, Guide click clean, probeUrl clean.
5. Install (`ob-plugin install --path`), installed health checks (`/healthz` 200, tab path 200 HTML, no dev-server markers, 401 without token), `ob-plugin compat-test` on the installed payload, then stress-test from the user's seat (first open, reload repeat, offline-ish failure path, rapid retry spam, language switch).

## 8. Privacy & Safety Constraints

- Zero secrets, zero personal information anywhere (placeholders only in README/CONFIG).
- No permissions requested (no vault, notifications, messages, uiControl).
- Third-party editor code is sandboxed opaque-origin (never same-origin with the dashboard); the plugin proxies only to the user's own Cloudflare account (the optional AI assistant path, §2) — no third-party telemetry.
- Tests use fresh temp dirs and ephemeral ports only; never touch live ports or real data.
- Runtime fetch surface: the AI proxy route (§2) calls the user's own Cloudflare Workers AI account when the assistant is used; otherwise fully local. Editor-side font/CDN references inside the sandboxed frame are part of the identical upstream app.
