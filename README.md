# OpenReel Video — for open-bot

The **OpenReel Video** editor (upstream: https://github.com/Augani/openreel-video,
MIT license) embedded as an open-bot dashboard tab. Professional,
browser-based video editing — a CapCut-class editor — running **100% on your
desktop**: no installation, no cloud uploads, no watermarks.

- Multi-track timeline (video, audio, image, text, graphics)
- Text animations, stickers, shapes, subtitles
- Audio mixing, effects, beat detection
- Color grading with LUTs, keyframe animations
- Export MP4 (H.264/H.265), WebM, audio formats — up to 4K
- Unlimited undo/redo; projects are saved and reopened as project files

## How it works

The whole editor (v2.0.1 upstream build, built with relative asset paths) is
shipped inside the plugin as three base64 archive parts (split to respect the
installer's 32 MiB per-file extraction cap). On the first tab open the page
server reassembles and unpacks it under the plugin's data directory and
serves it locally; the dashboard tab embeds it in a sandboxed frame. Editing
media never leaves the desktop.

## Privacy

- No permissions and no third-party network calls by default; the optional AI assistant talks only to the desktop's configured Cloudflare account (two optional settings, zero keys to paste in the editor).
- The editor runs in a sandboxed frame isolated from the dashboard; its
  project data stays in your browser's storage on this desktop.

## Credits

Upstream [OpenReel Video](https://github.com/Augani/openreel-video) by
Augustus Otu and contributors, MIT license. This plugin only packages and
embeds it for open-bot.

## Rebuilding the editor bundle

For maintainers (the committed `server/openreel-bundle-*.txt` parts already ship):

```sh
git clone --depth 1 https://github.com/Augani/openreel-video.git
cd openreel-video && pnpm install --filter @openreel/web... --ignore-scripts
pnpm --filter @openreel/core build:wasm
NODE_OPTIONS=--max-old-space-size=3072 pnpm --filter @openreel/web exec \
  vite build --base=./ --outDir dist-rel --emptyOutDir
bun scripts/pack.ts "$(pwd)/apps/web/dist-rel"   # from the plugin checkout
```

## Testing

`bun test` from the plugin root — `ob-plugin doctor` runs it automatically.
See DIRECTIVE.md for the full build and review plan. The committed
`server/openreel-bundle-*.txt` parts already ship; regenerate them with
`bun scripts/pack.ts` after rebuilding the dist.
