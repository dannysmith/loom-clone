# AI Agent Instructions

## About This Project

Building a personal Loom replacement — a native macOS recording app, backend server, and video delivery system.

## What This Is

A personal tool for recording, sharing, and hosting video — replacing Loom and Cap. It consists of three parts: a native macOS app for recording, a server for processing and management, and a CDN-backed delivery layer for serving videos to viewers.

This is a single-user tool. There are no team features, no social features, no viewer accounts. One person records videos; other people watch them via URLs.

### Why This Exists

Loom works, but: I don't own my URLs, I can't switch between camera and screen-share mid-recording, the interface is cluttered with features I don't use, Atlassian keeps adding AI bloat, and it costs more than it should for what I need.

Cap is open-source and lets me use my own domain, but it feels half-baked — things break randomly, the codebase feels uncared-for, and it's not something I'd bet my permanent video library on.

I want a tool I control completely, on a domain I own, that does exactly what I need and nothing more.

### How I Use Video

These are the real-world situations this tool needs to serve:

- **Quick Slack replacements** — One-off talking-head videos or quick screenshares shared in Slack in place of a text message. "Hey, here's how you do this." These are fast, often throwaway once the other person has watched them. Speed of recording and sharing is everything.
- **Async announcements and briefings** — Videos that go out in public Slack channels or get embedded in Google Docs and Notion pages. "Pre-brief for the senior leadership meeting" or "Welcoming Sarah to the company." These have a wider audience and a longer shelf life.
- **Document intros** — Short talking-head videos at the top of longer documents, whether internal or external (like client proposals). A personal way of introducing what's in the document below.
- **Evergreen learning content** — Screen shares and talking-head videos embedded in Notion, Google Docs, GitHub docs, and internal knowledge bases. Tutorials, process explanations, "why we do things this way" content. These are permanent — they'll still be in those knowledge bases years from now. Some of these I've historically exported and uploaded to YouTube just to ensure they remain publicly available long-term.
- **Longer assembled videos** — Product demos, detailed tutorials, help documents. These often involve recording multiple segments and assembling them into a single video. With good pause and mode-switching in the desktop app, the need for post-recording assembly is reduced — but it remains a use case for more polished content down the line.

## Architecture Overview

Three components exist today:

- **macOS Desktop App** (`app/LoomClone/`) — Swift & SwiftUI menubar app. Captures screen (ScreenCaptureKit), camera (AVCaptureSession), and microphone. Composites frames via CIContext/Metal, encodes to HLS fMP4 segments via AVAssetWriter, streams segments to the server over HTTP during recording. Also writes raw masters (ProRes screen, H.264 camera, AAC audio) locally as a safety net. Actors: `RecordingActor` (orchestration + metronome), `CompositionActor` (Metal rendering), `WriterActor` (HLS encoding), `UploadActor` (segment streaming + healing).
- **Server** (`server/`) — Hono + Bun. Receives HLS segments during recording, assembles playlists, stitches them into a pristine `source.mp4` and builds an `<H>p.mp4` presentation master (plus downscaled variants) from it via ffmpeg, and serves viewer pages + media at `/:slug`. Routes are split into four modules (api, admin, site, videos). Public feeds (RSS, JSON Feed, llms.txt) are served by the site module. `server/data/` holds per-video directories.
- **CDN Layer** — BunnyCDN pull zone in front of the Hetzner origin. `v.danny.is` CNAMEs to BunnyCDN; `origin.v.danny.is` is the direct-to-Hetzner hostname used as the pull zone origin. BunnyCDN caches all viewer-facing routes (video pages, media files, feeds) and bypasses cache for `/api/*` and `/admin/*`. Cache purging on video state changes is handled by `server/src/lib/cdn.ts` via the BunnyCDN purge API. Pull-zone setup steps are in `docs/developer/deployment.md`.

## Developer Docs

- `docs/developer/recording-pipeline.md` — how the macOS app captures, composites, encodes, and streams video. Actors, timing, mode switching, pause/resume, GPU recovery. Read before touching anything in `RecordingActor`, `CompositionActor`, `WriterActor`, or `UploadActor`.
- `docs/developer/streaming-and-healing.md` — how segments flow client → server, what gets written where, and how the post-stop / startup healing works. Read before touching anything in `UploadActor`, `HealAgent`, or `server/src/routes/api/videos.ts`.
- `docs/developer/server-routes-and-api.md` — complete reference for every server route: paths, request/response shapes, error codes, auth rules, content types. The "what does endpoint X do?" doc.
- `docs/developer/audio-post-processing.md` — the audio chains that produce the presentation master from the pristine source: the standard chain every recording gets (high-pass + two-pass loudnorm), and the opt-in cleanup chain (arnndn → afftdn → gate → dynaudnorm) switched by a global setting and per video. Model choice, skip conditions, fallbacks, the arnndn NaN guard, performance. Read before changing anything in the audio chain in `derivatives.ts`.
- `docs/developer/transcription.md` — how subtitles are generated (WhisperKit on Mac, TranscribeAgent lifecycle, model management, server-side indexing). Read before touching `TranscribeAgent`, `TranscriptionModelStatus`, or the transcript endpoint.
- `docs/developer/auth.md` — how authentication works end-to-end: API keys (`lck_`) for the macOS app, and admin auth (sessions + `lca_` tokens) for the web panel.
- `docs/developer/design.md` — the CSS system: token layers, class inventory, per-surface bundles, recipes and anti-patterns. Read before touching admin or viewer UI.
- `docs/developer/deployment.md` — VPS deployment: compose files, CI/CD pipeline, first-deploy runbook, CDN setup.
- `docs/developer/backup-and-restore.md` — the restic backup: what's backed up and why, one-time setup, the restore procedure.
- `docs/developer/build-configurations.md` — the macOS app's Debug/Release isolation (separate UserDefaults suites, Keychain services, recording dirs) and the install-prod flow.
- `docs/developer/operations.md` — how the system reports its own health: the healthchecks.io dead-man's-switch model, the self-check endpoint, backup/cron wiring, and the per-alert runbook. The "an alert fired, what now?" doc.
- `docs/developer/static-export-end-state.md` — the design constraint that keeps the public surface exportable to a static host at end-of-life. Read before adding anything dynamic to the viewer surface.
- `docs/developer/admin-client.md` — the admin's React package (`server/admin-client/`): layout, build and dev workflow, the Vite-manifest seam, the cover-image generator, why the player is a separate package, and the public-vs-admin dependency policy. Read before touching anything in `server/admin-client/`, `lib/vite-manifest.ts`, or the editor/cover admin routes.
- `docs/developer/admin-editor.md` — the web-based video editor itself: React app architecture, EDL format, how a commit is just a presentation rebuild, file layout, keyboard shortcuts. Read before touching anything in `server/admin-client/src/editor/`, `edit-render.ts`, `edit-transcript.ts`, or the EDL paths in `lib/processing/`.
- `docs/research/` — initial research from the project's design phase (pre-prototype). Historical — unlikely to be needed now that the system is built and running.
- `docs/archive/` — incident records, completed research audits, and the original requirements doc. Notable: `m2-pro-video-pipeline-failures.md` documents GPU hang failures on M2 Pro and their resolution.

## Building & Running

`bun run check:all` at the repo root runs every quality gate: the server's full suite (lint, format check, typecheck — including the `admin-client/` and `player/` sub-packages — and tests, same command CI runs) plus `make lint` and `make test` in `app/`. `check:server` / `check:app` run each half alone.

A Makefile at `app/Makefile` wraps common commands. Run `cd app && make help` to see all targets. Key ones:

- `make build` — build the main app (Debug)
- `make agent-build` — sandbox-compatible build for AI agents (see below)
- `make test` — run unit tests
- `make regen` — regenerate Xcode project from `project.yml`
- `make format` — run SwiftFormat on all Swift files
- `make lint` / `make lint-fix` — run SwiftLint / auto-fix violations
- `make run` — build "LoomClone Dev" (Debug, signed) and launch it, replacing a running copy
- `make ui CMD=…` / `make screenshot` — drive and look at the running dev app (see "Seeing and driving the app" below)

To build the Mac app as an agent, use `cd app && make agent-build` — it disables SwiftPM's nested sandbox (which the outer sandbox makes redundant) and skips codesigning, so products are Debug-unsigned. **It still needs the bash sandbox off**: Swift macro expansion runs `swift-plugin-server` as a subprocess, which the sandbox blocks, and the failure surfaces as a misleading `external macro implementation type 'ObservationMacros.ObservableMacro' could not be found … produced malformed response` on every `@Observable` type rather than as a permission error. If package resolution fails after a dependency change, `xcodebuild -resolvePackageDependencies` may need one approved unsandboxed run. `make agent-test` is the test-running equivalent, but `xcodebuild test` talks to `testmanagerd`, which the bash sandbox blocks — expect to need an unsandboxed run for the test step itself.

### Seeing and driving the app

A passing build is not a working UI. After changing the popover or any other UI, launch the dev app and look. All of these run outside the bash sandbox.

- **The dev app.** Debug builds are a separate app, "LoomClone Dev" (`is.danny.loomclone.dev`, a hammer in the menu bar), so it runs alongside Danny's installed copy with its own storage and its own macOS permissions (see `docs/developer/build-configurations.md`). `make run` builds it signed with the Apple account in Xcode, so permissions survive rebuilds.
- **The debug bridge.** Debug builds run a tiny HTTP server on `127.0.0.1:47323` (`App/DebugBridge.swift`, routes in `AppDelegate`; compiled out of Release). `make ui CMD=open` pins the popover open, so it stays open while Danny works in other apps or spaces; `CMD=close` unpins and closes it. `CMD=state` prints app and popover state, including the popover's window, content and fitting sizes. `CMD='get /mode?value=cameraOnly'` calls any route. Add routes there when an agent needs to drive or read something new.
- **Screenshots.** `make screenshot` captures the open popover into `docs/tasks-todo/temporary/screenshots/` and prints the path; `make screenshot WINDOW=Settings` captures a window by title. It captures by window ID, so it works even when the popover is on another space. The preview area shows the real camera or screen.
- **Accessibility and mouse.** `make ui CMD=tree`, `CMD='click Camera'`, `CMD='press Camera'` and `CMD='drag Temperature 0.8'` use accessibility and real mouse events (`scripts/ui.swift`). They only work when the app is frontmost on the current space: macOS doesn't expose a background popover's contents, and mouse events go to whatever is on screen. A state change made through the bridge doesn't go through AppKit's click handling, so a bug that only happens on a real click needs these, or Danny.
- **The menu bar item can't be clicked from a script on macOS 27.** A system process, MenuBarAgent, draws every status item and refuses accessibility presses (and on Danny's MacBook the item is often hidden behind the notch). Use the bridge to open the popover.
- **Logs:** `/usr/bin/log show --last 10m --predicate 'process == "LoomClone Dev"' --style compact`, or `log stream` with the same predicate. Use the full path: in zsh, `log` is a shell builtin.

### Skills

Apple's skills are installed at user level in `~/.claude/skills` and are more current than a model's training: `swiftui-specialist` and `swiftui-whats-new-27` for SwiftUI work, and `swift-concurrency-pro` for code that crosses isolation boundaries (capture callbacks, the pipeline actors, the preview layers).

Direct commands (for reference or when you need different flags):

- **macOS app**: `xcodebuild -project app/LoomClone.xcodeproj -scheme LoomClone -configuration Debug -destination 'platform=macOS' build`. Do NOT run `bun run dev` or start the dev server unless explicitly asked.
- **Server**: see `server/CLAUDE.md` for scripts (lint, format, typecheck, test, dev) and testing conventions. `cd server && bun run dev` runs the hot-reload server on `http://localhost:3000`.
- **Xcode project**: `app/project.yml` (XcodeGen) is the source of truth. After editing it, run `cd app && xcodegen generate` (or `make regen`) to regenerate `LoomClone.xcodeproj`. The generated project is gitignored with one exception — `project.xcworkspace/xcshareddata/swiftpm/Package.resolved` is tracked, because it's the only record of which transitive dependency versions the app was built against. `xcodegen generate` leaves it alone; a `rm -rf LoomClone.xcodeproj` will show it as deleted until the next build restores it, so `git restore` it rather than committing the deletion. **Also run `make regen` after adding or removing any `.swift` file** — sources are discovered at generate time, not at build time, so xcodebuild won't find them otherwise.
- **USB camera AV sync in debug builds**: Running from Xcode with the ZV-1 (or other UVC cameras) causes CMIO synchronizer log spam that creates I/O back-pressure, dropping video frames and causing AV desync. This does NOT happen in production builds or when running the debug `.app` directly from Finder. Test recording quality with the production build, not from Xcode.

## Task Management

- Uncompleted tasks live in `docs/tasks-todo/`. Tasks with a number that is or starts with `x` (eg `task-x-thing.md` or `task-x3-thing.md`) are unprioritised.
- Completed tasks are moved to `docs/tasks-done/` and have today's ISO date added to their title so `task-2-thing.md` → `task-2026-01-01-2-thing.md`.
- `task-0-scratchpad.md` is never completed and is a running scratchpad for smaller tasks and checklists. Never edit this file unless specifically asked to - leave that to the user.

## Project Structure

```
├── app/
│   ├── LoomClone/                        # macOS menubar app
│   │   ├── App/                          #   coordinator, app entry, Settings scene
│   │   ├── Capture/                      #   screen, camera, mic capture managers
│   │   ├── Helpers/                      #   pure/testable logic (RecordingClock, SourceHealthTracker, AppExclusionState,
│   │   │                                 #   CameraCadenceMonitor, SegmentLedger) + preview managers, APIKeyStore, APIKeyStatus
│   │   ├── Models/                       #   recording timeline, presets, modes
│   │   ├── Pipeline/                     #   RecordingActor (+extensions), WriterActor, CompositionActor, UploadActor, HealAgent, TranscribeAgent, APIClient
│   │   └── UI/                           #   SwiftUI views, overlay window, popover, SettingsView
│   ├── LoomCloneTests/                   # XCTest unit tests for pure-logic layers
│   ├── LoomClone.xcodeproj/             # generated — do not edit directly
│   └── project.yml                       # XcodeGen source of truth
├── icons/                                # app icon: AppIcon.icon (Icon Composer source) + Blender 3D render (see its README)
├── server/                               # Hono + Bun server (see server/CLAUDE.md)
│   ├── CLAUDE.md                         #   scripts, layout, testing conventions
│   ├── admin-client/                     #   Vite + React apps served in the admin panel
│   │   └── src/                          #     editor/ (video editor), cover/ (cover generator)
│   ├── biome.jsonc                       #   lint + format config
│   ├── public/                           #   static assets served at /static/* (also robots.txt, site.webmanifest)
│   │   ├── admin-client/                 #     gitignored admin-client build output (built in Docker/CI)
│   │   ├── images/                       #     favicons etc.
│   │   ├── js/                           #     admin-page scripts
│   │   ├── player/                       #     committed Vidstack player bundle (built from server/player/)
│   │   └── styles/                       #     vanilla CSS with @layer + custom properties
│   ├── player/                           #   Vite build for the self-hosted Vidstack player (pinned vidstack + hls.js)
│   └── src/
│       ├── index.ts                      #   entry — initDb() + boots createApp()
│       ├── app.ts                        #   side-effect-free createApp() factory (use this in tests)
│       ├── test-utils.ts                 #   temp-dir test isolation helpers
│       ├── lib/                          #   paths, store, lifecycle, playlist, derivatives, captions, errors, url, file-serve, site-config — co-located __tests__/
│       │   └── processing/               #     post-processing: step registry, reconcile(), steps table, EDL, isProbablyPlayable, backfill
│       ├── views/                        #   hono/jsx components: layouts/, viewer/, admin/
│       └── routes/                       #   four modules, each with co-located __tests__/
│           ├── api/                      #     /api/* — bearer-authed JSON API (health, videos CRUD)
│           ├── admin/                    #     /admin — session/bearer-authed admin panel
│           ├── site/                     #     root redirect, well-known files, feeds (RSS, JSON, llms.txt), oEmbed
│           └── videos/                   #     /:slug viewer surface (page, embed, media, metadata)
├── docs/
│   ├── developer/                        # living developer docs — full annotated list in "Developer Docs" above
│   ├── tasks-todo/                       # active/upcoming work
│   ├── tasks-done/                       # completed task write-ups
│   ├── research/                         # historical: initial research (pre-prototype)
│   └── archive/                          # incident records, completed audits, original requirements
├── AGENTS.md                             # this file (also referenced by CLAUDE.md)
└── CLAUDE.md                             # points at AGENTS.md
```
