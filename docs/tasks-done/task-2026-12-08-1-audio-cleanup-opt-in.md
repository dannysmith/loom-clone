# Task 1: Make audio cleanup opt-in

The server's audio chain (arnndn → afftdn → agate → dynaudnorm) is too aggressive for clean Yeti recordings and can leave voices garbled. Until the replacement chain is worked out in `~/dev/loomclone-audiolab`, every recording gets only a light standard chain, and the full cleanup becomes something you opt into.

## Design

- **Two chains inside the `presentation` step**, not two registry steps (the master is one file, and everything viewer-facing is cut from it):
  - standard (always): `highpass=f=60 → loudnorm` (two-pass). 60 Hz rather than 80 because the audiolab found 80 audibly thins Danny's ~85 Hz voice. No mono collapse: that decision belongs to the audiolab.
  - cleanup (opt-in): today's chain, wrapped in the same high-pass and loudnorm.
  - If cleanup fails, fall back to the standard chain, then to a plain remux.
- **`videos.audio_cleanup`** (default false) records each video's choice, so edit commits and re-runs keep it. Set from the global setting when a recording is created. Existing videos get false; rebuilding them is manual.
- **Global setting** "Automatic audio cleanup", off by default, as a toggle on Settings → General, stored in a new key/value `settings` table.
- **Per-video button** on the Processing tab: rebuild with/without cleanup. It flips the flag and starts a `present` run.
- The activity feed records which chain built the master.

## Checklist

- [x] Schema + migration: `settings` table, `videos.audio_cleanup`
- [x] `lib/settings.ts`; snapshot into `createVideo`; copy in `duplicateVideo`
- [x] Two chains in `derivatives.ts`; fallback order in `buildPresentation`; activity-feed event
- [x] Settings toggle + route
- [x] Processing-tab button + route
- [x] Tests
- [x] Docs: `audio-post-processing.md` (including that loudnorm always runs in dynamic mode on these recordings), `server-routes-and-api.md`
- [x] `bun run check:all`
- [x] Danny: checked the toggle and buttons, listened to both chains on corpus clips. Standard sounds like the raw recording at the right volume; cleanup shows the problems the audiolab is working on.
