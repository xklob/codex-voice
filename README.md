# codex voice

Obsidian desktop plugin for live full-duplex WebRTC voice sessions via `codex app-server`.

## Features

- Full-duplex voice calls via `codex app-server --listen stdio://` and WebRTC (`thread/realtime/start`).
- Windows WSL (`wsl.exe`) and native CLI execution modes, with automatic Windows-to-WSL path translation (`C:\...` and `\\wsl.localhost\...`).
- Dynamic voice catalog sync (`account/voiceSettings/read` + `account/voiceSettings/write`, with `thread/realtime/listVoices` fallback).
- Live audio input/output level meters, mute control, transcript log, and active note / selection context injection (`thread/realtime/appendText`).
- Built on the `klob // Standard Design` visual palette (`#fafaf8` / `#171717`, `#007500` / `#00ff00`, `0px` square geometry, Space Grotesk).

## Development

```bash
npm install
npm test
npm run typecheck
npm run build
```

Build outputs `main.js` and `styles.css` alongside `manifest.json`.
