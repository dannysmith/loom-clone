import { eq } from "drizzle-orm";
import { getDb } from "../db/client";
import { settings } from "../db/schema";

// Global settings edited in the admin (Settings → General). Each one is a row in
// the `settings` table, written the first time it's changed; until then it has
// the default its getter returns. Callers use the typed accessors below, never
// raw keys.

const AUDIO_CLEANUP_KEY = "audio_cleanup";

// Whether new recordings get the audio cleanup chain. Off by default, because
// the chain can over-process an already-clean recording (see
// docs/developer/audio-post-processing.md). Read once, when a recording is
// created: each video keeps its own copy in `videos.audio_cleanup`.
export async function getAudioCleanupDefault(): Promise<boolean> {
  const [row] = await getDb()
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, AUDIO_CLEANUP_KEY));
  return row?.value === "true";
}

export async function setAudioCleanupDefault(enabled: boolean): Promise<void> {
  const value = String(enabled);
  await getDb()
    .insert(settings)
    .values({ key: AUDIO_CLEANUP_KEY, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } });
}
