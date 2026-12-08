import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createApp } from "../../../app";
import { getAudioCleanupDefault, setAudioCleanupDefault } from "../../../lib/settings";
import { createVideo, getVideo, setVideoStatus } from "../../../lib/store";
import { setupTestEnv, type TestEnv, teardownTestEnv } from "../../../test-utils";

let env: TestEnv;

beforeEach(async () => {
  env = await setupTestEnv();
});

afterEach(async () => {
  await teardownTestEnv(env);
});

describe("settings general pane (system health + stats)", () => {
  test("renders health and stats on a clean system", async () => {
    const app = createApp();
    const res = await app.request("/admin/settings");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("All checks passing");
    expect(html).toContain("Data volume");
    expect(html).toContain("Video data");
    // No backup marker in dev/tests — the row degrades, never crashes.
    expect(html).toContain("Not recorded yet");
  });

  test("shows the audio cleanup setting, off by default", async () => {
    const app = createApp();
    const html = await (await app.request("/admin/settings")).text();
    expect(html).toContain("Clean up audio on new recordings");
    expect(await getAudioCleanupDefault()).toBe(false);
  });

  test("renders the failure list when a check fails", async () => {
    const video = await createVideo();
    await setVideoStatus(video.id, "processing_failed");

    const app = createApp();
    const html = await (await app.request("/admin/settings")).text();
    expect(html).not.toContain("All checks passing");
    expect(html).toContain("failed processing");
    expect(html).toContain(video.slug);
  });
});

// POST a urlencoded form, with the matching Origin admin mutations need.
function postForm(fields: Record<string, string>) {
  return {
    method: "POST",
    headers: { Origin: "http://localhost", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  } as const;
}

describe("POST /admin/settings/audio-cleanup", () => {
  test("turning it on applies to recordings made afterwards, not before", async () => {
    const app = createApp();
    const before = await createVideo();

    const res = await app.request("/admin/settings/audio-cleanup", postForm({ enabled: "true" }));
    expect(res.status).toBe(200);
    // The re-rendered form shows the stored value.
    expect(await res.text()).toContain("checked");

    expect((await createVideo()).audioCleanup).toBe(true);
    expect((await getVideo(before.id))?.audioCleanup).toBe(false);
  });

  test("an unchecked box (no field sent) turns it off", async () => {
    const app = createApp();
    await setAudioCleanupDefault(true);

    const res = await app.request("/admin/settings/audio-cleanup", postForm({}));
    expect(await res.text()).not.toContain("checked");
    expect(await getAudioCleanupDefault()).toBe(false);
  });
});
