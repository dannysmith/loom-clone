import type { Context } from "hono";
import { Hono } from "hono";
import { join, resolve, sep } from "path";
import type { ProcessingStepKind } from "../../db/schema";
import { purgeVideo } from "../../lib/cdn";
import { chaptersExist } from "../../lib/chapters";
import { ConflictError, ValidationError } from "../../lib/errors";
import { listEvents, logEvent } from "../../lib/events";
import { probeJson } from "../../lib/ffprobe";
import { listVideoFiles } from "../../lib/files";
import { duplicateVideo, permanentlyDeleteVideo } from "../../lib/lifecycle";
import { DATA_DIR } from "../../lib/paths";
import { scheduleReprocess } from "../../lib/processing/pipeline";
import { canReprocess, computeReadiness, reprocessability } from "../../lib/processing/readiness";
import { REGENERABLE_KINDS, takesAudioChain } from "../../lib/processing/registry";
import { hasActiveRun } from "../../lib/processing/run-lock";
import { slugFromTitle } from "../../lib/slug-utils";
import {
  checkSlugAvailable,
  getTranscript,
  setVideoAudioCleanup,
  trashVideo,
  untrashVideo,
  updateSlug,
  updateVideo,
  validateSlugFormat,
} from "../../lib/store";
import { addTagToVideo, getVideoTags, listTags, removeTagFromVideo } from "../../lib/tags";
import {
  deleteCandidate,
  listThumbnailCandidates,
  promoteCandidate,
  saveCustomThumbnail,
} from "../../lib/thumbnails";
import { VideoDetailPage, VideoTabsSection } from "../../views/admin/pages/VideoDetailPage";
import { ThumbnailPicker } from "../../views/admin/partials/ThumbnailPicker";
import {
  DescriptionDisplay,
  DescriptionEdit,
  NotesDisplay,
  NotesEdit,
  SlugDisplay,
  SlugEdit,
  TitleDisplay,
  TitleEdit,
  VideoTagsControl,
  VisibilityDisplay,
  VisibilityEdit,
} from "../../views/admin/partials/VideoFields";
import { type AdminEnv, requireVideo } from "./helpers";

const videoRoutes = new Hono<AdminEnv>();

// --- Video detail ---

function parseTab(q: string | undefined): "events" | "files" | "transcript" | "processing" {
  if (q === "files") return "files";
  if (q === "transcript") return "transcript";
  if (q === "processing") return "processing";
  return "events";
}

videoRoutes.get("/:id", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  const video = result;

  const activeTab = parseTab(c.req.query("tab"));
  // Surface the reprocess outcome so the redirect after the POST isn't a silent
  // no-op: `queued` means it'll start once the current run settles; `skipped`
  // means a resumable run was already in progress and there was nothing to add.
  const reprocessedParam = c.req.query("reprocessed");
  const reprocessNotice =
    reprocessedParam === "queued"
      ? "A run is already in progress — your re-run is queued and will start when it finishes."
      : reprocessedParam === "skipped"
        ? "Nothing to do — a post-processing run is already in progress."
        : undefined;
  const [
    videoTags,
    allTags,
    events,
    files,
    thumbnailCandidates,
    transcript,
    hasChapters,
    readiness,
  ] = await Promise.all([
    getVideoTags(video.id),
    listTags(),
    listEvents(video.id),
    listVideoFiles(video.id),
    listThumbnailCandidates(video.id),
    getTranscript(video.id),
    chaptersExist(video.id),
    computeReadiness(video),
  ]);

  return c.html(
    <VideoDetailPage
      video={video}
      videoTags={videoTags}
      allTags={allTags}
      events={events}
      files={files}
      thumbnailCandidates={thumbnailCandidates}
      transcript={transcript}
      activeTab={activeTab}
      hasChapters={hasChapters}
      readiness={readiness}
      reprocessNotice={reprocessNotice}
      runInFlight={hasActiveRun(video.id)}
    />,
  );
});

// --- Video field editing ---

videoRoutes.get("/:id/partials/title", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  return c.html(<TitleDisplay video={result} />);
});

videoRoutes.get("/:id/partials/title/edit", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  return c.html(<TitleEdit video={result} />);
});

videoRoutes.patch("/:id/title", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  const body = await c.req.parseBody();
  const title = String(body.title ?? "").trim() || null;
  const video = await updateVideo(result.id, { title });
  c.header("HX-Trigger", "video-updated");
  return c.html(<TitleDisplay video={video} />);
});

videoRoutes.get("/:id/partials/slug", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  return c.html(<SlugDisplay video={result} />);
});

videoRoutes.get("/:id/partials/slug/edit", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  return c.html(<SlugEdit video={result} />);
});

videoRoutes.get("/:id/partials/slug/check", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  const slug = String(c.req.query("slug") ?? "").trim();
  if (!slug || slug === result.slug) return c.body(null);
  try {
    validateSlugFormat(slug);
    checkSlugAvailable(slug, { videoId: result.id });
    return c.body(null);
  } catch (err) {
    const message =
      err instanceof ValidationError || err instanceof ConflictError ? err.message : "Invalid slug";
    return c.html(<span class="editable-error">{message}</span>);
  }
});

videoRoutes.get("/:id/partials/slug/from-title", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  if (!result.title) return c.text("", 400);
  return c.text(slugFromTitle(result.title));
});

videoRoutes.patch("/:id/slug", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.parseBody();
  const newSlug = String(body.slug ?? "").trim();
  try {
    const video = await updateSlug(id, newSlug);
    c.header("HX-Trigger", "video-updated");
    return c.html(<SlugDisplay video={video} />);
  } catch (err) {
    const result = await requireVideo(c);
    if (result instanceof Response) return result;
    const message =
      err instanceof ValidationError || err instanceof ConflictError ? err.message : "Invalid slug";
    return c.html(<SlugEdit video={result} error={message} />);
  }
});

videoRoutes.get("/:id/partials/description", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  return c.html(<DescriptionDisplay video={result} />);
});

videoRoutes.get("/:id/partials/description/edit", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  return c.html(<DescriptionEdit video={result} />);
});

videoRoutes.patch("/:id/description", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  const body = await c.req.parseBody();
  const description = String(body.description ?? "").trim() || null;
  const video = await updateVideo(result.id, { description });
  c.header("HX-Trigger", "video-updated");
  return c.html(<DescriptionDisplay video={video} />);
});

videoRoutes.get("/:id/partials/notes", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  return c.html(<NotesDisplay video={result} />);
});

videoRoutes.get("/:id/partials/notes/edit", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  return c.html(<NotesEdit video={result} />);
});

videoRoutes.patch("/:id/notes", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  const body = await c.req.parseBody();
  const notes = String(body.notes ?? "").trim() || null;
  const video = await updateVideo(result.id, { notes });
  c.header("HX-Trigger", "video-updated");
  return c.html(<NotesDisplay video={video} />);
});

videoRoutes.get("/:id/partials/visibility", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  return c.html(<VisibilityDisplay video={result} />);
});

videoRoutes.get("/:id/partials/visibility/edit", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  return c.html(<VisibilityEdit video={result} />);
});

videoRoutes.patch("/:id/visibility", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  const body = await c.req.parseBody();
  const visibility = String(body.visibility ?? "") as "public" | "unlisted" | "private";
  if (!["public", "unlisted", "private"].includes(visibility))
    return c.text("Invalid visibility", 400);
  const video = await updateVideo(result.id, { visibility });
  c.header("HX-Trigger", "video-updated");
  return c.html(<VisibilityDisplay video={video} />);
});

// --- Tabs partial ---

videoRoutes.get("/:id/partials/tabs", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  const activeTab = parseTab(c.req.query("tab"));
  const [events, files, transcript, readiness] = await Promise.all([
    listEvents(result.id),
    listVideoFiles(result.id),
    getTranscript(result.id),
    computeReadiness(result),
  ]);
  return c.html(
    <VideoTabsSection
      video={result}
      events={events}
      files={files}
      transcript={transcript}
      readiness={readiness}
      activeTab={activeTab}
    />,
  );
});

// --- File preview ---

const LANG_MAP: Record<string, string> = {
  ".json": "json",
  ".m3u8": "plaintext",
  ".xml": "xml",
  ".html": "html",
  ".css": "css",
  ".js": "javascript",
  ".ts": "typescript",
  ".md": "markdown",
};

videoRoutes.get("/:id/partials/file-preview", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  const filePath = c.req.query("path") ?? "";
  // Containment check by resolved path (allowlist), not a `..` denylist:
  // whatever the query contains, the resolved target must stay inside the
  // video's own directory.
  const videoDir = resolve(DATA_DIR, result.id);
  const fullPath = resolve(videoDir, filePath);
  if (!filePath || !fullPath.startsWith(videoDir + sep)) {
    return c.text("Invalid path", 400);
  }
  const file = Bun.file(fullPath);
  if (!(await file.exists())) return c.text("File not found", 404);
  const content = await file.text();
  const ext = filePath.substring(filePath.lastIndexOf("."));
  const lang = LANG_MAP[ext] ?? "plaintext";
  return c.html(
    <>
      <div class="file-preview-header">
        <span class="file-preview-filename">{filePath}</span>
        <button type="button" class="btn btn--sm" onclick="this.closest('dialog').close()">
          Close
        </button>
      </div>
      <div class="file-preview-body">
        <pre>
          <code class={`language-${lang}`}>{content}</code>
        </pre>
      </div>
    </>,
  );
});

// --- Video tag assignment ---

async function renderTagsControl(c: Context<AdminEnv>): Promise<Response> {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  const [videoTags, allTags] = await Promise.all([getVideoTags(result.id), listTags()]);
  c.header("HX-Trigger", "video-updated");
  return c.html(<VideoTagsControl video={result} videoTags={videoTags} allTags={allTags} />);
}

videoRoutes.post("/:id/tags", async (c) => {
  const body = await c.req.parseBody();
  const tagId = Number(body.tagId);
  if (Number.isFinite(tagId)) {
    await addTagToVideo(c.req.param("id"), tagId);
  }
  return renderTagsControl(c);
});

videoRoutes.delete("/:id/tags/:tagId", async (c) => {
  await removeTagFromVideo(c.req.param("id"), Number(c.req.param("tagId")));
  return renderTagsControl(c);
});

// --- Thumbnail picker ---

videoRoutes.get("/:id/partials/thumbnails", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  const candidates = await listThumbnailCandidates(result.id);
  return c.html(<ThumbnailPicker video={result} candidates={candidates} />);
});

videoRoutes.post("/:id/thumbnail/promote", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.parseBody();
  const candidateId = String(body.candidateId ?? "");
  if (!candidateId) return c.text("Missing candidateId", 400);

  const ok = await promoteCandidate(id, candidateId);
  if (!ok) return c.text("Candidate not found", 404);

  await logEvent(id, "thumbnail_promoted", { candidateId });
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  purgeVideo(result.slug);

  c.header("HX-Trigger", "video-updated");
  const candidates = await listThumbnailCandidates(id);
  return c.html(<ThumbnailPicker video={result} candidates={candidates} />);
});

videoRoutes.delete("/:id/thumbnail/candidates/:candidateId", async (c) => {
  const id = c.req.param("id");
  const candidateId = c.req.param("candidateId");
  const result = await requireVideo(c);
  if (result instanceof Response) return result;

  const outcome = await deleteCandidate(id, candidateId);
  if (outcome === "invalid-id") return c.text("Invalid candidate id", 400);
  if (outcome === "not-found") return c.text("Candidate not found", 404);
  if (outcome === "is-promoted") return c.text("Cannot delete the active thumbnail", 409);
  if (outcome === "last-candidate")
    return c.text("Cannot delete the last thumbnail candidate", 409);

  await logEvent(id, "thumbnail_deleted", { candidateId });

  c.header("HX-Trigger", "video-updated");
  const candidates = await listThumbnailCandidates(id);
  return c.html(<ThumbnailPicker video={result} candidates={candidates} />);
});

const MAX_UPLOAD_SIZE = 5 * 1024 * 1024; // 5 MB
const MAX_UPLOAD_WIDTH = 3840;

// Probe the image's pixel width via ffprobe. Returns null if ffprobe isn't
// available or can't read the file (in which case the caller proceeds —
// saveCustomThumbnail will resize regardless). Writes a temp file because
// ffprobe needs a path, not a buffer.
async function probeImageWidth(videoId: string, imageData: ArrayBuffer): Promise<number | null> {
  const tmpPath = join(
    DATA_DIR,
    videoId,
    "derivatives",
    "thumbnail-candidates",
    "_upload-check.tmp",
  );
  await Bun.write(tmpPath, imageData);
  try {
    const data = (await probeJson([
      "-v",
      "quiet",
      "-print_format",
      "json",
      "-show_streams",
      "-select_streams",
      "v:0",
      tmpPath,
    ])) as { streams?: Array<{ width?: number }> } | null;
    return data?.streams?.[0]?.width ?? null;
  } finally {
    const { rm } = await import("fs/promises");
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

// Shared validation for the two thumbnail-upload routes (the JSON
// add-candidate and the auto-promoting HTMX upload). Returns the image bytes,
// or an error message for the caller to wrap in its own response format.
async function validateThumbnailUpload(
  videoId: string,
  body: Record<string, string | File>,
): Promise<{ imageData: ArrayBuffer } | { error: string }> {
  const file = body.thumbnail;
  if (!(file instanceof File)) return { error: "No file uploaded" };
  if (file.size > MAX_UPLOAD_SIZE) return { error: "File too large (max 5 MB)" };
  if (!file.type.startsWith("image/jpeg") && !file.type.startsWith("image/png")) {
    return { error: "Only JPEG and PNG uploads accepted" };
  }
  const imageData = await file.arrayBuffer();
  const width = await probeImageWidth(videoId, imageData);
  if (width !== null && width > MAX_UPLOAD_WIDTH) {
    return { error: `Image too wide (${width}px, max ${MAX_UPLOAD_WIDTH}px)` };
  }
  return { imageData };
}

// Save a thumbnail JPEG as a candidate without promoting it.
videoRoutes.post("/:id/thumbnail/add-candidate", async (c) => {
  const id = c.req.param("id");
  const result = await requireVideo(c);
  if (result instanceof Response) return result;

  const upload = await validateThumbnailUpload(id, await c.req.parseBody());
  if ("error" in upload) return c.json({ error: upload.error }, 400);

  const candidateId = await saveCustomThumbnail(id, upload.imageData);
  await logEvent(id, "thumbnail_uploaded", { candidateId, source: "cover-generator" });

  return c.json({ ok: true, candidateId });
});

videoRoutes.post("/:id/thumbnail/upload", async (c) => {
  const id = c.req.param("id");
  const upload = await validateThumbnailUpload(id, await c.req.parseBody());
  if ("error" in upload) return c.text(upload.error, 400);

  const candidateId = await saveCustomThumbnail(id, upload.imageData);
  await logEvent(id, "thumbnail_uploaded", { candidateId });

  // Auto-promote the newly uploaded custom thumbnail.
  await promoteCandidate(id, candidateId);
  await logEvent(id, "thumbnail_promoted", { candidateId });

  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  purgeVideo(result.slug);

  c.header("HX-Trigger", "video-updated");
  const candidates = await listThumbnailCandidates(id);
  return c.html(<ThumbnailPicker video={result} candidates={candidates} />);
});

// --- Video actions ---

videoRoutes.post("/:id/trash", async (c) => {
  await trashVideo(c.req.param("id"));
  return c.redirect("/admin");
});

videoRoutes.post("/:id/untrash", async (c) => {
  const id = c.req.param("id");
  await untrashVideo(id);
  return c.redirect(`/admin/videos/${id}`);
});

videoRoutes.post("/:id/delete-permanently", async (c) => {
  try {
    await permanentlyDeleteVideo(c.req.param("id"));
  } catch (err) {
    if (err instanceof ConflictError) return c.text(err.message, 409);
    throw err;
  }
  return c.redirect("/admin/trash");
});

videoRoutes.post("/:id/duplicate", async (c) => {
  const duplicate = await duplicateVideo(c.req.param("id"));
  return c.redirect(`/admin/videos/${duplicate.id}`);
});

// Re-run the post-processing pipeline for the whole video. The default is a
// `present` run: rebuild the presentation master and everything cut from it,
// from the preserved source and whatever EDL is on disk — so a reprocess of an
// edited video regenerates the same edit rather than discarding it. With
// `rebuild=hls` it's an `intake` run instead, re-stitching source.mp4 from the
// segments first, which is only possible while they're still there.
// reconcile() drives the status.
videoRoutes.post("/:id/reprocess", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;

  if (!canReprocess(result)) {
    return c.text(`Cannot reprocess a video with status "${result.status}"`, 400);
  }

  const body = await c.req.parseBody();
  const rebuildFromHls = body.rebuild === "hls";
  if (rebuildFromHls) {
    const { canRebuildSource } = await reprocessability(result);
    if (!canRebuildSource) {
      return c.text("Cannot rebuild — the source's HLS segments are gone", 400);
    }
  }

  await logEvent(result.id, "reprocess_requested", rebuildFromHls ? { rebuild: "hls" } : undefined);
  const outcome = scheduleReprocess(result.id, {
    source: result.source,
    intent: rebuildFromHls ? "intake" : "present",
  });

  return c.redirect(`/admin/videos/${result.id}?tab=processing&reprocessed=${outcome}`);
});

// Turn the audio cleanup chain on or off for this video, then rebuild its
// presentation with the new choice: a `present` run, the same as "Re-run
// post-processing", so the master and everything cut from it are regenerated.
videoRoutes.post("/:id/audio-cleanup", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;

  if (!canReprocess(result)) {
    return c.text(`Cannot reprocess a video with status "${result.status}"`, 400);
  }
  if (!takesAudioChain(result)) {
    return c.text("Audio cleanup only applies to recordings with their original audio", 400);
  }

  const enabled = (await c.req.parseBody()).enabled === "true";
  await setVideoAudioCleanup(result.id, enabled);
  await logEvent(result.id, "reprocess_requested", { audioCleanup: enabled });
  const outcome = scheduleReprocess(result.id, { source: result.source, intent: "present" });

  return c.redirect(`/admin/videos/${result.id}?tab=processing&reprocessed=${outcome}`);
});

// Regenerate a single derivative from whatever it declares as its input — the
// pristine source for a source-group artifact, the presentation master for a
// presentation-group one. Restricted to REGENERABLE_KINDS, which excludes the
// two steps that have dependents (`source` and `presentation`); regenerating
// either of those is a whole-video run. The per-file tmp→rename makes a
// single-artifact regenerate atomic.
videoRoutes.post("/:id/reprocess/:kind", async (c) => {
  const result = await requireVideo(c);
  if (result instanceof Response) return result;
  const kind = c.req.param("kind") as ProcessingStepKind;

  if (!canReprocess(result)) {
    return c.text(`Cannot reprocess a video with status "${result.status}"`, 400);
  }
  if (!REGENERABLE_KINDS.has(kind)) {
    return c.text(`"${kind}" cannot be regenerated standalone`, 400);
  }
  // Every regenerable step depends on the source either directly or through the
  // presentation master, so a valid source is the precondition for all of them.
  const { sourceValid } = await reprocessability(result);
  if (!sourceValid) {
    return c.text("Cannot regenerate — source.mp4 is missing or invalid", 400);
  }

  await logEvent(result.id, "reprocess_requested", { only: kind });
  const outcome = scheduleReprocess(result.id, { source: result.source, intent: "only", kind });

  return c.redirect(`/admin/videos/${result.id}?tab=processing&reprocessed=${outcome}`);
});

export default videoRoutes;
