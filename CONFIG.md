# Configuring openreel-video with the user

This plugin needs **no configuration**: no settings, no API keys, no vault
keys, no accounts. Install it and open the **OpenReel Video** tab in the
dashboard.

## What this plugin needs

- The editor ships fully inside the plugin (the first tab open unpacks it once,
  which takes a few seconds). Editing is 100% local.
- **AI assistant (optional)**: to connect the editor's built-in AI assistant to
  the desktop's own Cloudflare Workers AI models, set the two settings below.
  The Cloudflare API token itself is **not** a plugin setting — the plugin reads
  the desktop's configured Cloudflare credential through `ob-api-key cloudflare`
  at request time; it is never copied, stored, or shown by the plugin.

## Settings

Change with `ob-plugin settings openreel-video KEY=value` (or the Plugins page).

| key | type | default | what to ask the user |
| --- | ---- | ------- | -------------------- |
| cfaccountid | string | *(empty)* | The Cloudflare **account ID** for Workers AI (32 hex chars; visible in the Cloudflare dashboard or via `cf-ai whoami`). Until it is set, the editor's AI assistant answers that the account must be configured. |
| aimodel | string | @cf/meta/llama-3.3-70b-instruct-fp8-fast | The Workers AI model ID used by the assistant (tool-capable instruct model recommended). |

## Vault keys

None. The AI path authenticates with the desktop's existing Cloudflare
credential (`ob-api-key cloudflare`), read fresh per request and never logged.

## Language

The dashboard's language (Config page → Langue) arrives automatically — the
`language` field in `~/.config/open-bot/plugin-openreel-video.json` and the
`x-open-bot-language` header on every proxied request (`?lang=` rides the
app frame URL for client-side reads). The editor itself also offers its own
language picker in its Project settings; it ships with a full French
interface.

## Walkthrough

1. For the AI assistant: set `cfaccountid` (and optionally `aimodel`) with
   `ob-plugin settings openreel-video cfaccountid=<id> (and optionally aimodel=<model ID>)` — the user may have to
   approve the settings change on the dashboard.
2. Reload the OpenReel Video tab; the assistant is then connected without any
   key to paste (its "Connect" sheet will already show a working connection).

## Verify

- Open the **OpenReel Video** tab in the dashboard: after a short
  "Preparing the editor…" moment (first open only), the editor's welcome
  screen appears. Create a project and import any local video file to
  confirm editing works.

## Troubleshooting

- **Projects do not reopen by themselves after a reload**: the editor runs in a
  secure frame, so browser auto-save is unavailable. Save your work with the
  editor's own project menu (save project as a file) and reopen that file to
  continue.
- **Stuck on "Preparing the editor…"**: wait — the very first open unpacks
  the full editor (tens of MB). If it stays stuck, use **Reload**, or remove
  `~/.open-bot/pages-data/openreel-video/` and reopen the tab to re-extract.
- **Browser requirements**: the editor needs a Chromium-class browser
  (Chrome/Edge 94+) for hardware video encoding; older browsers will warn
  inside the editor itself.
