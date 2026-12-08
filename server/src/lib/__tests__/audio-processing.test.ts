import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir } from "fs/promises";
import { join } from "path";
import { setupTestEnv, type TestEnv, teardownTestEnv } from "../../test-utils";
import { _parseLoudnormJson, applyAudioChain } from "../derivatives";
import { DATA_DIR } from "../paths";

const ffmpegAvailable = Bun.which("ffmpeg") !== null;
const sayAvailable = Bun.which("say") !== null;

let env: TestEnv;

beforeEach(async () => {
  env = await setupTestEnv();
});

afterEach(async () => {
  await teardownTestEnv(env);
});

// --- parseLoudnormJson (pure logic) ---

describe("parseLoudnormJson", () => {
  test("extracts measurement from typical ffmpeg stderr", () => {
    const stderr = `
[Parsed_loudnorm_2 @ 0x600003c44000]
{
	"input_i" : "-21.75",
	"input_tp" : "-18.06",
	"input_lra" : "0.30",
	"input_thresh" : "-31.75",
	"output_i" : "-14.05",
	"output_tp" : "-10.31",
	"output_lra" : "0.00",
	"output_thresh" : "-24.05",
	"normalization_type" : "linear",
	"target_offset" : "0.05"
}
`;
    const result = _parseLoudnormJson(stderr);
    expect(result.input_i).toBe("-21.75");
    expect(result.input_tp).toBe("-18.06");
    expect(result.input_lra).toBe("0.30");
    expect(result.input_thresh).toBe("-31.75");
    expect(result.target_offset).toBe("0.05");
  });

  test("throws on missing JSON", () => {
    expect(() => _parseLoudnormJson("no json here")).toThrow("No loudnorm JSON found");
  });

  test("throws on incomplete JSON", () => {
    const stderr = '{ "input_i": "-20" }';
    expect(() => _parseLoudnormJson(stderr)).toThrow('Missing "input_tp"');
  });
});

// --- End-to-end audio processing ---

// Generate a test source.mp4 with a sine tone + video
async function generateTestSource(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const outPath = join(dir, "source.mp4");
  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=3:size=320x240:rate=15",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=3:sample_rate=48000",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-c:a",
      "aac",
      "-b:a",
      "64k",
      "-movflags",
      "+faststart",
      "-f",
      "mp4",
      outPath,
    ],
    { stderr: "pipe", stdout: "pipe" },
  );
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) throw new Error(`fixture generation failed: ${stderr}`);
  return outPath;
}

// Measure the integrated loudness of a file using ffmpeg loudnorm in measure mode
async function measureLUFS(filePath: string): Promise<number> {
  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-y",
      "-hide_banner",
      "-i",
      filePath,
      "-af",
      "loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json",
      "-f",
      "null",
      "-",
    ],
    { stderr: "pipe", stdout: "pipe" },
  );
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) throw new Error(`LUFS measurement failed: ${stderr}`);

  const lastBrace = stderr.lastIndexOf("}");
  const firstBrace = stderr.lastIndexOf("{", lastBrace);
  const json = JSON.parse(stderr.substring(firstBrace, lastBrace + 1)) as { input_i: string };
  return Number.parseFloat(json.input_i);
}

describe("applyAudioChain (end-to-end)", () => {
  test.skipIf(!ffmpegAvailable)(
    "processes audio and output LUFS is within ±1 of -14",
    async () => {
      const dir = join(DATA_DIR, "test-audio");
      const sourcePath = await generateTestSource(dir);

      const outPath = join(dir, "1080p.mp4");

      await applyAudioChain(sourcePath, outPath);

      // The chain writes a NEW file and leaves the input untouched — that's what
      // keeps source.mp4 pristine and reprocessing repeatable.
      expect(Bun.file(outPath).size).toBeGreaterThan(0);
      expect(await Bun.file(sourcePath).exists()).toBe(true);

      // Verify output loudness is within ±1 LU of target (-14 LUFS).
      const lufs = await measureLUFS(outPath);
      expect(lufs).toBeGreaterThan(-15);
      expect(lufs).toBeLessThan(-13);
    },
    60_000,
  );

  test.skipIf(!ffmpegAvailable)(
    "preserves video track (dimensions unchanged)",
    async () => {
      const dir = join(DATA_DIR, "test-audio-video");
      const sourcePath = await generateTestSource(dir);
      const outPath = join(dir, "1080p.mp4");

      await applyAudioChain(sourcePath, outPath);

      // Verify video dimensions are preserved via ffprobe.
      const proc = Bun.spawn(
        [
          "ffprobe",
          "-v",
          "quiet",
          "-print_format",
          "json",
          "-show_streams",
          "-select_streams",
          "v:0",
          outPath,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      const data = JSON.parse(stdout) as { streams?: Array<{ width?: number; height?: number }> };
      expect(data.streams?.[0]?.width).toBe(320);
      expect(data.streams?.[0]?.height).toBe(240);
    },
    60_000,
  );

  test.skipIf(!ffmpegAvailable)(
    "is idempotent — re-running produces valid output",
    async () => {
      const dir = join(DATA_DIR, "test-audio-idempotent");
      const sourcePath = await generateTestSource(dir);
      const once = join(dir, "once.mp4");
      const twice = join(dir, "twice.mp4");

      await applyAudioChain(sourcePath, once);
      await applyAudioChain(once, twice);

      // Both runs produce valid files.
      expect(Bun.file(once).size).toBeGreaterThan(0);
      expect(Bun.file(twice).size).toBeGreaterThan(0);

      // Running the chain over its own output stays on target. Nothing should do
      // this — `sourcePristine` exists to prevent it — but a double-processed
      // file being merely over-treated rather than broken is worth knowing.
      const lufs = await measureLUFS(twice);
      expect(lufs).toBeGreaterThan(-15);
      expect(lufs).toBeLessThan(-13);
    },
    120_000,
  );
});

// A 3 s tone followed by 3 s of low white noise (~-55 dB mean) standing in for
// room tone in a pause.
async function generateTonePauseFixture(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const outPath = join(dir, "source.mp4");
  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=size=320x240:rate=15:duration=6:color=black",
      "-filter_complex",
      [
        "sine=frequency=220:duration=3:sample_rate=48000[tone]",
        "anoisesrc=duration=3:amplitude=0.003:color=white:sample_rate=48000[pause]",
        "[tone][pause]concat=n=2:v=0:a=1[out]",
      ].join(";"),
      "-map",
      "0:v",
      "-map",
      "[out]",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-movflags",
      "+faststart",
      outPath,
    ],
    { stderr: "pipe", stdout: "pipe" },
  );
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) throw new Error(`tone/pause fixture failed: ${stderr}`);
  return outPath;
}

describe("applyAudioChain (standard chain)", () => {
  test.skipIf(!ffmpegAvailable)(
    "leaves the room tone in pauses rather than gating it out",
    async () => {
      const dir = join(DATA_DIR, "test-audio-standard-pause");
      const sourcePath = await generateTonePauseFixture(dir);
      const outPath = join(dir, "out.mp4");

      await applyAudioChain(sourcePath, outPath);

      // The pause goes in at ~-55 dB and loudnorm only raises it. A gate or
      // denoiser would push it far below -60; the standard chain has neither.
      const pauseDb = await meanVolume(outPath, 3.5, 2);
      expect(pauseDb).toBeGreaterThan(-60);
    },
    60_000,
  );
});

// --- Chain-effect tests: noise floor + dynamic-range compression ---

// Build a multi-segment fixture from real macOS `say` TTS: loud speech
// (5 s), noise pad (4 s ~-50 dBFS), quiet speech (5 s, -8 dB vs loud),
// noise pad (4 s), loud speech (5 s). Total 23 s.
//
// Real speech is required: arnndn/afftdn (correctly) attenuate non-voice
// signals like sine tones, leaving nothing for the gate or dynaudnorm to
// act on. TTS output passes through the denoise stage as voice content.
async function generateMultiSegmentFixture(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const aiffPath = join(dir, "tts.aiff");
  const wavPath = join(dir, "tts.wav");
  const outPath = join(dir, "source.mp4");

  // 1. Generate ~7 s of TTS (default voice).
  const sayProc = Bun.spawn(
    [
      "say",
      "-o",
      aiffPath,
      "The quick brown fox jumps over the lazy dog. The rain in Spain falls mainly on the plain. She sells seashells by the seashore.",
    ],
    { stderr: "pipe", stdout: "pipe" },
  );
  const [sayErr, sayExit] = await Promise.all([
    new Response(sayProc.stderr).text(),
    sayProc.exited,
  ]);
  if (sayExit !== 0) throw new Error(`say failed: ${sayErr}`);

  // 2. Transcode to mono 48 kHz WAV, exactly 5 s.
  const wavProc = Bun.spawn(
    [
      "ffmpeg",
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      aiffPath,
      "-ac",
      "1",
      "-ar",
      "48000",
      "-t",
      "5",
      wavPath,
    ],
    { stderr: "pipe", stdout: "pipe" },
  );
  const [wavErr, wavExit] = await Promise.all([
    new Response(wavProc.stderr).text(),
    wavProc.exited,
  ]);
  if (wavExit !== 0) throw new Error(`speech transcode failed: ${wavErr}`);

  // Sandboxed environments (e.g. an AI agent's bash sandbox) let `say` exit 0
  // while writing an empty file — the speech-synthesis service is blocked.
  // Without this guard that surfaces much later as a cryptic loudnorm
  // "measured_I=-inf" failure in pass 2.
  // An empty file makes volumedetect itself fail — treat that as silence too.
  const speechVolume = await meanVolume(wavPath, 0, 5).catch(() => Number.NEGATIVE_INFINITY);
  if (speechVolume < -60) {
    throw new Error(
      `say produced a silent file (mean ${speechVolume} dB) — speech synthesis is ` +
        "probably blocked by a sandbox; run these tests unsandboxed",
    );
  }

  // 3. Build fixture: 3× speech split (one quiet, two loud) + 2× noise pads.
  const filterComplex = [
    "[1:a]asplit=3[s1][s2][s3]",
    "[s1]volume=1.0[t1]",
    "anoisesrc=duration=4:amplitude=0.003:color=white:sample_rate=48000,asetnsamples=n=1024[n1]",
    "[s2]volume=0.4[t2]",
    "anoisesrc=duration=4:amplitude=0.003:color=white:sample_rate=48000,asetnsamples=n=1024[n2]",
    "[s3]volume=1.0[t3]",
    "[t1][n1][t2][n2][t3]concat=n=5:v=0:a=1[out]",
  ].join(";");

  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=size=320x240:rate=15:duration=23:color=black",
      "-i",
      wavPath,
      "-filter_complex",
      filterComplex,
      "-map",
      "0:v",
      "-map",
      "[out]",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-shortest",
      "-movflags",
      "+faststart",
      outPath,
    ],
    { stderr: "pipe", stdout: "pipe" },
  );
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) throw new Error(`multi-segment fixture failed: ${stderr}`);
  return outPath;
}

// Mean volume over a [start, start+length] window, in dB.
async function meanVolume(file: string, start: number, length: number): Promise<number> {
  const proc = Bun.spawn(
    [
      "ffmpeg",
      "-y",
      "-hide_banner",
      "-nostats",
      "-loglevel",
      "info",
      "-ss",
      String(start),
      "-t",
      String(length),
      "-i",
      file,
      "-af",
      "volumedetect",
      "-vn",
      "-f",
      "null",
      "-",
    ],
    { stderr: "pipe", stdout: "pipe" },
  );
  const [stderr, exit] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exit !== 0) throw new Error(`volumedetect failed: ${stderr}`);
  const match = /mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/.exec(stderr);
  if (!match?.[1]) throw new Error(`no mean_volume in: ${stderr}`);
  return Number.parseFloat(match[1]);
}

// The cleanup chain with the fallback noise floor, as used when no silence
// could be profiled.
const CLEANUP = { cleanup: { noiseFloorDb: -50 } };

describe("applyAudioChain (cleanup chain effects, needs macOS say)", () => {
  test.skipIf(!ffmpegAvailable || !sayAvailable)(
    "gate floors the noise pad in silent regions",
    async () => {
      const dir = join(DATA_DIR, "test-audio-noise-floor");
      const sourcePath = await generateMultiSegmentFixture(dir);
      const outPath = join(dir, "out.mp4");

      await applyAudioChain(sourcePath, outPath, CLEANUP);

      // Fixture layout: t1 0-5s (loud), n1 5-9s (noise pad), t2 9-14s
      // (quiet), n2 14-18s (noise pad), t3 18-23s. Sample 2 s in the
      // middle of n1 (with a small lead-in to clear gate release tail).
      // Mean volume must sit well below the gate threshold (-45 dBFS).
      const padDb = await meanVolume(outPath, 6, 2);
      expect(padDb).toBeLessThan(-50);
    },
    60_000,
  );

  test.skipIf(!ffmpegAvailable || !sayAvailable)(
    "dynaudnorm levels the two speech segments to within ~4 dB",
    async () => {
      const dir = join(DATA_DIR, "test-audio-dynamic-range");
      const sourcePath = await generateMultiSegmentFixture(dir);
      const outPath = join(dir, "out.mp4");

      await applyAudioChain(sourcePath, outPath, CLEANUP);

      // Loud speech t1 (0-5 s), quiet speech t2 (9-14 s, -8 dB before
      // processing). Sample 2 s windows comfortably inside each.
      const loudDb = await meanVolume(outPath, 1.5, 2);
      const quietDb = await meanVolume(outPath, 10.5, 2);

      // Input gap is 8 dB. After dynaudnorm + loudnorm we expect this
      // significantly compressed. Allow up to 4 dB residual gap.
      expect(Math.abs(loudDb - quietDb)).toBeLessThan(4);
    },
    60_000,
  );
});
