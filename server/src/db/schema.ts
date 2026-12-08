import { index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Timestamps are ISO-8601 text (from `new Date().toISOString()`) rather than
// SQLite CURRENT_TIMESTAMP, because CURRENT_TIMESTAMP returns naive UTC
// ("YYYY-MM-DD HH:MM:SS" with no Z suffix) which `new Date(...)` parses as
// local time in JS — a timezone bug waiting to happen. Application-side
// ISO defaults keep the format consistent across every write path.
const nowIso = (): string => new Date().toISOString();

// Note on enums: `{ enum: [...] }` is a TypeScript-level constraint, not a
// SQL CHECK constraint. SQLite will accept any string; the store layer is
// responsible for only writing valid values. Good enough for a single-user
// personal tool.

// Video lifecycle / orchestration states. Single-valued and behaviour-driving:
// the "how far through post-processing" granularity lives in the derived
// readiness badge computed from video_processing_steps, not here.
//
//   recording        — capturing / uploading segments (serves live HLS)
//   healing          — segments missing, being backfilled (serves HLS)
//   processing       — core pipeline running; no stable validated MP4 yet (HLS)
//   ready            — stable validated source.mp4 exists (serves MP4)
//   reprocessing     — manual or post-edit regeneration in progress (last-good)
//   processing_failed— HLS plays, but core post-processing failed (needs attention)
//   incomplete       — never /completed; serves whatever partial HLS exists
//   deleting         — being permanently deleted
export const VIDEO_STATUSES = [
  "recording",
  "healing",
  "processing",
  "ready",
  "reprocessing",
  "processing_failed",
  "incomplete",
  "deleting",
] as const;
export type VideoStatus = (typeof VIDEO_STATUSES)[number];

export const videos = sqliteTable(
  "videos",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    status: text("status", { enum: VIDEO_STATUSES }).notNull().default("recording"),
    visibility: text("visibility", { enum: ["public", "unlisted", "private"] })
      .notNull()
      .default("unlisted"),
    title: text("title"),
    description: text("description"),
    notes: text("notes"),
    // Cached at completion so list views don't need to sum segment durations.
    durationSeconds: real("duration_seconds"),
    // Metadata columns populated by the post-processing pipeline (ffprobe + recording.json).
    width: integer("width"),
    height: integer("height"),
    aspectRatio: real("aspect_ratio"),
    fileBytes: integer("file_bytes"),
    cameraName: text("camera_name"),
    microphoneName: text("microphone_name"),
    // Deliberately an open string, unlike the constrained neighbours: values
    // are derived from the Mac's recording.json (e.g. "terminal_failure",
    // "gpu_wobble" — see derivatives.ts) and a new health state must not
    // require touching the schema.
    recordingHealth: text("recording_health"),
    source: text("source", { enum: ["recorded", "uploaded"] })
      .notNull()
      .default("recorded"),
    createdAt: text("created_at").notNull().$defaultFn(nowIso),
    updatedAt: text("updated_at").notNull().$defaultFn(nowIso),
    // Set on first transition to `ready` (first time a stable validated MP4
    // exists) and not overwritten thereafter. Drives the stale-file cleanup
    // cutoff and feed pubDate.
    completedAt: text("completed_at"),
    trashedAt: text("trashed_at"),
    lastEditedAt: text("last_edited_at"),
    // False means this video's source.mp4 already has the audio chain baked
    // into it — the in-place `audio` step from before the presentation-master
    // restructure. Gates one thing: whether the presentation step applies the
    // audio chain. Also means the original audio is unrecoverable for that
    // video, so a retroactive chain reprocess leaves it alone.
    sourcePristine: integer("source_pristine", { mode: "boolean" }).notNull().default(true),
    // Whether the presentation master gets the audio cleanup chain (denoise,
    // gate, leveling) on top of the standard one. Copied from the global
    // setting when a recording is created, then changed per video from the
    // admin, so every rebuild of this video keeps the same choice.
    audioCleanup: integer("audio_cleanup", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [
    index("videos_trashed_at_idx").on(t.trashedAt),
    index("videos_created_at_idx").on(t.createdAt),
  ],
);

// Replaces the old segments.json sidecar. Durations come from the client's
// x-segment-duration header on upload; on-disk presence remains the source
// of truth for whether a segment is actually playable.
export const videoSegments = sqliteTable(
  "video_segments",
  {
    videoId: text("video_id")
      .notNull()
      .references(() => videos.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    durationSeconds: real("duration_seconds").notNull(),
    uploadedAt: text("uploaded_at").notNull().$defaultFn(nowIso),
  },
  (t) => [primaryKey({ columns: [t.videoId, t.filename] })],
);

// Post-processing checklist. One row per (videoId, kind) recording the OUTCOME
// of each post-processing step — whether we produced or received it and how that
// attempt went. This is a generation/receipt ledger, NOT a live inventory of
// what's on disk: a derivative deleted by hand does not update this table.
// Anything asking "is this servable right now?" checks the row state (`ready`)
// AND a cheap disk `stat`, so the table stays honest without ever serving a
// phantom file.
//
// There is no auto-retry: a failed step is recovered by a manual reprocess.
//
// NOTE: this is an UNORDERED key set, not the run order. `PROCESSING_STEPS` in
// registry.ts is the ordering authority.
//
// Each kind belongs to one of two artifact groups. SOURCE-group artifacts
// derive from the pristine source.mp4 and change only when it does; PRESENTATION
// -group artifacts derive from the <H>p.mp4 presentation master and are
// regenerated together whenever anything about the presentation changes (an
// edit, a reprocess, a future watermark).
export const PROCESSING_STEP_KINDS = [
  "source",
  "metadata",
  "presentation",
  "thumbnail",
  "variant_720",
  "variant_1080",
  "storyboard",
  "captions",
  "peaks",
  "editor_storyboard",
  "suggested_edits",
  "transcript",
  "words",
  "title_suggestion",
  "description_suggestion",
  "chapter_titles",
] as const;
export type ProcessingStepKind = (typeof PROCESSING_STEP_KINDS)[number];

export const PROCESSING_STEP_STATES = ["pending", "ready", "failed", "skipped"] as const;
export type ProcessingStepState = (typeof PROCESSING_STEP_STATES)[number];

export const videoProcessingSteps = sqliteTable(
  "video_processing_steps",
  {
    videoId: text("video_id")
      .notNull()
      .references(() => videos.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: PROCESSING_STEP_KINDS }).notNull(),
    state: text("state", { enum: PROCESSING_STEP_STATES }).notNull().default("pending"),
    producedAt: text("produced_at"),
    sizeBytes: integer("size_bytes"),
    error: text("error"),
    updatedAt: text("updated_at").notNull().$defaultFn(nowIso),
  },
  (t) => [primaryKey({ columns: [t.videoId, t.kind] })],
);

// Permanent-URL requirement: renaming a slug inserts the old slug here.
// Lookup order at the viewer route is videos.slug → slug_redirects.old_slug
// → 301 to current slug.
export const slugRedirects = sqliteTable(
  "slug_redirects",
  {
    oldSlug: text("old_slug").primaryKey(),
    videoId: text("video_id")
      .notNull()
      .references(() => videos.id, { onDelete: "cascade" }),
    createdAt: text("created_at").notNull().$defaultFn(nowIso),
  },
  (t) => [index("slug_redirects_video_id_idx").on(t.videoId)],
);

// Palette names for the `color` column. Stored as readable strings (not hex)
// so they're meaningful in queries and event logs. CSS maps these to actual
// OKLCH values via custom properties. The constraint is application-side
// (same pattern as status/visibility enums).
//
// Aligned with the brand palette (docs/tasks-todo/task-1-admin-styling.md).
// Legacy values "gray", "teal", "indigo" stored on existing rows still
// render via CSS aliases in tokens.css but can no longer be picked.
export const TAG_COLORS = [
  "pink",
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "brown",
  "grey",
] as const;
export type TagColor = (typeof TAG_COLORS)[number];

// Sort orders for videos on a tag's public page and per-tag feeds.
//   date-desc — newest first (default; matches the rest of the site)
//   date-asc  — oldest first
//   alpha     — alphanumeric by title (falling back to slug for untitled videos)
export const TAG_VIDEO_SORTS = ["date-desc", "date-asc", "alpha"] as const;
export type TagVideoSort = (typeof TAG_VIDEO_SORTS)[number];

export const tags = sqliteTable("tags", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  color: text("color").notNull().default("grey"),
  // Same semantics as videos: private (default) means no public page;
  // public/unlisted require a slug. unlisted = X-Robots-Tag noindex but
  // reachable by URL.
  visibility: text("visibility", { enum: ["public", "unlisted", "private"] })
    .notNull()
    .default("private"),
  // Optional — only required when visibility is unlisted or public. Unique
  // within the tags table; cross-namespace uniqueness (against video slugs
  // and the two redirect tables) is enforced at the application layer.
  slug: text("slug").unique(),
  description: text("description"),
  videoSort: text("video_sort", { enum: TAG_VIDEO_SORTS }).notNull().default("date-desc"),
  createdAt: text("created_at").notNull().$defaultFn(nowIso),
});

// Mirrors slug_redirects but for tag slug renames. Lookup order at the viewer
// route is videos.slug → slug_redirects → tags.slug → tag_slug_redirects.
export const tagSlugRedirects = sqliteTable(
  "tag_slug_redirects",
  {
    oldSlug: text("old_slug").primaryKey(),
    tagId: integer("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    createdAt: text("created_at").notNull().$defaultFn(nowIso),
  },
  (t) => [index("tag_slug_redirects_tag_id_idx").on(t.tagId)],
);

export const videoTags = sqliteTable(
  "video_tags",
  {
    videoId: text("video_id")
      .notNull()
      .references(() => videos.id, { onDelete: "cascade" }),
    tagId: integer("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.videoId, t.tagId] }),
    // The composite PK covers (video_id, tag_id) queries by prefix; this
    // index handles the reverse lookup (all videos for a given tag).
    index("video_tags_tag_id_idx").on(t.tagId),
  ],
);

// Audit log for interesting events. Per-segment uploads are deliberately
// NOT logged here — 150 events per recording would drown out the signal.
// `type` is an open string (not an enum) so we can add new event types
// without a migration. `data` is JSON text.
export const videoEvents = sqliteTable(
  "video_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    videoId: text("video_id")
      .notNull()
      .references(() => videos.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    data: text("data"),
    createdAt: text("created_at").notNull().$defaultFn(nowIso),
  },
  (t) => [index("video_events_video_id_created_at_idx").on(t.videoId, t.createdAt)],
);

// API keys — bearer tokens for the macOS app and any future programmatic
// clients. Plaintext is never stored: `hashedToken` holds sha256(token).
// `name` is a human label ("macbook M2 Pro") to make `keys:list` useful.
// The unique constraint on hashed_token doubles as the lookup index.
export const apiKeys = sqliteTable("api_keys", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  hashedToken: text("hashed_token").notNull().unique(),
  createdAt: text("created_at").notNull().$defaultFn(nowIso),
  lastUsedAt: text("last_used_at"),
  revokedAt: text("revoked_at"),
});

// Admin tokens — bearer tokens for admin API access (scripting, automation).
// Separate system from the macOS app's `lck_` recording API keys: different
// table, different prefix (`lca_`), different security boundary.
export const adminTokens = sqliteTable("admin_tokens", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  hashedToken: text("hashed_token").notNull().unique(),
  createdAt: text("created_at").notNull().$defaultFn(nowIso),
  lastUsedAt: text("last_used_at"),
  revokedAt: text("revoked_at"),
});

// Transcript storage — separate table (consistent with videoSegments,
// videoEvents, videoTags pattern). 1:1 with videos; the SRT/VTT file
// lives on disk at data/<id>/derivatives/captions.srt, this table holds
// the parsed plain text for display and FTS search.
export const videoTranscripts = sqliteTable("video_transcripts", {
  videoId: text("video_id")
    .primaryKey()
    .references(() => videos.id, { onDelete: "cascade" }),
  format: text("format").notNull(), // 'srt' | 'vtt'
  plainText: text("plain_text").notNull(),
  wordCount: integer("word_count").notNull(),
  createdAt: text("created_at").notNull().$defaultFn(nowIso),
});

// Global settings edited in the admin, one row per key. A missing row means the
// setting has its default, which lives in src/lib/settings.ts alongside the
// typed accessors.
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// Inferred types — export for use in store and routes.
export type Video = typeof videos.$inferSelect;
export type VideoInsert = typeof videos.$inferInsert;
export type VideoSegment = typeof videoSegments.$inferSelect;
export type VideoProcessingStep = typeof videoProcessingSteps.$inferSelect;
export type VideoProcessingStepInsert = typeof videoProcessingSteps.$inferInsert;
export type SlugRedirect = typeof slugRedirects.$inferSelect;
export type Tag = typeof tags.$inferSelect;
export type TagSlugRedirect = typeof tagSlugRedirects.$inferSelect;
export type VideoTag = typeof videoTags.$inferSelect;
export type VideoEvent = typeof videoEvents.$inferSelect;
export type VideoTranscript = typeof videoTranscripts.$inferSelect;
export type ApiKey = typeof apiKeys.$inferSelect;
export type AdminToken = typeof adminTokens.$inferSelect;
