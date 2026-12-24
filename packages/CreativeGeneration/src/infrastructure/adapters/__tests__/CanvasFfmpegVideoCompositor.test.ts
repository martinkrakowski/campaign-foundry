import { describe, test, expect, vi, afterEach } from "vitest";
import { spawn as realSpawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const fsHook = vi.hoisted(() => ({
  mkdtemp: undefined as undefined | ((prefix: string) => Promise<string>),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdtemp: (prefix: string) => (fsHook.mkdtemp ? fsHook.mkdtemp(prefix) : actual.mkdtemp(prefix)),
  };
});
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import {
  MOTION_KINDS,
  resolveTimeline,
  restT,
  TEXT_EFFECT_VALUES,
  type CopyTimeline,
  type BriefTemplate,
  type CreativeTemplateLayer,
  type MotionKind,
  type VideoCompositeRequest,
} from "@campaignfoundry/CampaignOrchestration";
import { createRequire } from "node:module";
import { NodeCanvasCompositor } from "../NodeCanvasCompositor.js";

const require = createRequire(import.meta.url);
const ffmpegStatic = require("ffmpeg-static") as string | null;
import {
  CanvasFfmpegVideoCompositor,
  DEFAULT_ENCODE_TIMEOUT_MS,
  DEFAULT_KILL_GRACE_MS,
  MAX_CONCURRENT_ENCODES,
  MAX_DURATION_SEC,
  MAX_FPS,
  VideoCompositeValidationError,
  type FfmpegSpawn,
} from "../CanvasFfmpegVideoCompositor.js";

import { projectRoot } from "@campaignfoundry/shared";
import { fsInputs } from "./fs-inputs.js";
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];

interface Mp4Box {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly payload: number;
}

/** Tiny ISO-BMFF walker: top-level box types in order, with `moov`'s mvhd duration. */
function parseMp4Boxes(bytes: Buffer, start = 0, end = bytes.length): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    let payload = offset + 8;
    if (size === 1) {
      size = Number(bytes.readBigUInt64BE(offset + 8));
      payload = offset + 16;
    } else if (size === 0) {
      size = end - offset;
    }
    boxes.push({ type, start: offset, end: offset + size, payload });
    offset += size;
  }
  return boxes;
}

function mvhdDuration(bytes: Buffer): number {
  const moov = parseMp4Boxes(bytes).find((b) => b.type === "moov");
  if (!moov) throw new Error("no moov box");
  const mvhd = parseMp4Boxes(bytes, moov.payload, moov.end).find((b) => b.type === "mvhd");
  if (!mvhd) throw new Error("no mvhd box");
  const version = bytes.readUInt8(mvhd.payload);
  // version 0: creation(4) modification(4) timescale(4) duration(4); version 1: 8/8/4/8.
  return version === 1
    ? Number(bytes.readBigUInt64BE(mvhd.payload + 4 + 8 + 8 + 4))
    : bytes.readUInt32BE(mvhd.payload + 4 + 4 + 4 + 4);
}

/** The mvhd duration in seconds (duration / timescale), either mvhd version. */
function mvhdSeconds(bytes: Buffer): number {
  const moov = parseMp4Boxes(bytes).find((b) => b.type === "moov");
  if (!moov) throw new Error("no moov box");
  const mvhd = parseMp4Boxes(bytes, moov.payload, moov.end).find((b) => b.type === "mvhd");
  if (!mvhd) throw new Error("no mvhd box");
  const version = bytes.readUInt8(mvhd.payload);
  // Same layouts as mvhdDuration; v0 timescale sits at +12, v1 at +20.
  return version === 1
    ? Number(bytes.readBigUInt64BE(mvhd.payload + 24)) / bytes.readUInt32BE(mvhd.payload + 20)
    : bytes.readUInt32BE(mvhd.payload + 16) / bytes.readUInt32BE(mvhd.payload + 12);
}

/** Track display dimensions from the tkhd box (fixed-point 16.16 in the last 8 bytes). */
function tkhdDimensions(bytes: Buffer): { readonly width: number; readonly height: number } {
  const moov = parseMp4Boxes(bytes).find((b) => b.type === "moov");
  if (!moov) throw new Error("no moov box");
  const trak = parseMp4Boxes(bytes, moov.payload, moov.end).find((b) => b.type === "trak");
  if (!trak) throw new Error("no trak box");
  const tkhd = parseMp4Boxes(bytes, trak.payload, trak.end).find((b) => b.type === "tkhd");
  if (!tkhd) throw new Error("no tkhd box");
  return {
    width: bytes.readUInt32BE(tkhd.end - 8) / 65536,
    height: bytes.readUInt32BE(tkhd.end - 4) / 65536,
  };
}

const background = (): Uint8Array => {
  const c = createCanvas(16, 16);
  c.getContext("2d").fillRect(0, 0, 16, 16);
  return c.toBuffer("image/png");
};

const videoRequest = (over: Partial<VideoCompositeRequest> = {}): VideoCompositeRequest => ({
  background: background(),
  message: "Hi",
  brandColor: "#1473E6",
  logoPath: "assets/inputs/hydra-logo.png",
  canvas: { ratio: "9:16" },
  pixelSize: { width: 108, height: 192 },
  layout: "headline-bottom",
  tone: "bold",
  durationSec: 2,
  fps: 12,
  motion: "ken-burns-in",
  sampleAt: [0, 1],
  ...over,
});

function fakeFfmpeg(opts: {
  code?: number | null;
  stderr?: string;
  stdout?: Buffer;
  delayMs?: number;
  writeFalse?: boolean;
  error?: unknown;
  missingStdio?: boolean;
  throwOnWrite?: unknown;
  alreadyKilled?: boolean;
  closeOnWriteThrow?: number | null;
  /** Never emit close; record kill signals (optionally close on the given signal). */
  hang?: boolean;
  closeOnSignal?: NodeJS.Signals;
  signals?: NodeJS.Signals[];
}): FfmpegSpawn {
  return (_command, args) => {
    const outPath = args[args.length - 1];
    if (opts.missingStdio) {
      const proc = Object.assign(new EventEmitter(), {
        stdin: null,
        stdout: null,
        stderr: null,
        killed: false,
        kill() {
          proc.killed = true;
          return true;
        },
      });
      return proc as never;
    }

    const stdin = new PassThrough({ highWaterMark: 1024 * 1024 });
    if (!opts.writeFalse) stdin.resume();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const proc = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      killed: Boolean(opts.alreadyKilled),
      kill(signal?: NodeJS.Signals) {
        proc.killed = true;
        opts.signals?.push(signal ?? "SIGTERM");
        if (opts.hang) {
          if (signal === opts.closeOnSignal) queueMicrotask(() => proc.emit("close", null, signal));
          return true;
        }
        queueMicrotask(() => proc.emit("close", opts.code ?? 1, null));
        return true;
      },
    });
    if (opts.hang) return proc as never;

    if (opts.writeFalse) {
      Object.defineProperty(stdin, "write", {
        configurable: true,
        writable: true,
        value: () => {
          queueMicrotask(() => stdin.emit("drain"));
          return false;
        },
      });
    }

    if (opts.throwOnWrite !== undefined) {
      stdin.write = (() => {
        queueMicrotask(() => proc.emit("close", opts.closeOnWriteThrow ?? 0, null));
        throw opts.throwOnWrite;
      }) as typeof stdin.write;
    }

    stdin.on("finish", () => {
      setTimeout(() => {
        if (opts.error !== undefined) {
          proc.emit("error", opts.error);
          return;
        }
        const errText = opts.stderr ?? "";
        const chunkSize = 3_000;
        for (let i = 0; i < errText.length; i += chunkSize) {
          stderr.write(errText.slice(i, i + chunkSize));
        }
        stderr.end();
        stdout.end();
        if ((opts.code ?? 0) === 0)
          writeFileSync(outPath, opts.stdout ?? Buffer.from("xxxxftypxxxxmoovxxxx"));
        proc.emit("close", opts.code ?? 0);
      }, opts.delayMs ?? 5);
    });

    return proc as never;
  };
}

const ffmpegPath = typeof ffmpegStatic === "string" ? ffmpegStatic : null;
const ffmpegProbe = ffmpegPath
  ? spawnSync(ffmpegPath, ["-version"], { encoding: "utf8", timeout: 5_000 })
  : undefined;
const ffmpegOk = ffmpegProbe?.status === 0;
const skipReason = ffmpegOk
  ? undefined
  : `ffmpeg-static binary cannot execute${ffmpegProbe?.error ? ` (${ffmpegProbe.error.message})` : ffmpegProbe ? ` (exited ${ffmpegProbe.status})` : " (path is null)"}`;

describe("CanvasFfmpegVideoCompositor", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    fsHook.mkdtemp = undefined;
  });

  // Local machines without a working binary may skip the real-binary tests;
  // CI must never skip them silently, or a broken binary would ship green.
  test.runIf(process.env.CI)("the ffmpeg-static binary executes on CI", () => {
    expect(ffmpegOk, skipReason).toBe(true);
  });

  test.skipIf(!ffmpegOk)(
    skipReason ?? "rejects cleanly when the real binary exits early on a bad flag (EPIPE on stdin)",
    async () => {
      const spawn: FfmpegSpawn = (command, args, options) =>
        realSpawn(command, ["-not-a-real-flag", ...args], options);
      const compositor = new CanvasFfmpegVideoCompositor({
        spawn,
        inputs: fsInputs(projectRoot()),
      });
      await expect(
        compositor.compositeVideo(videoRequest({ durationSec: 5, fps: 30 })),
      ).rejects.toSatisfy((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        expect(message).toMatch(/Unrecognized option|not-a-real-flag/);
        // No absolute path survives (the banner's lone "/" separators are not paths).
        expect(message).not.toMatch(/(?:^|[\s'"=])\/[^\s/]+\//);
        return true;
      });
      // The gate was released: a follow-up encode with a healthy fake still runs.
      const next = new CanvasFfmpegVideoCompositor({
        spawn: fakeFfmpeg({}),
        ffmpegPath: "/opt/ffmpeg",
        inputs: fsInputs(projectRoot()),
      });
      await expect(next.compositeVideo(videoRequest({ sampleAt: [] }))).resolves.toBeTruthy();
    },
  );

  test.skipIf(!ffmpegOk)(
    skipReason ?? "encodes a playable mp4 from 24 frames at 12 fps (108×192)",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "cf-video-"));
      try {
        const compositor = new CanvasFfmpegVideoCompositor({ inputs: fsInputs(projectRoot()) });
        const out = await compositor.compositeVideo(videoRequest({ sampleAt: [0, 0.5, 1] }));
        writeFileSync(join(dir, "clip.mp4"), out.video);
        const bytes = Buffer.from(out.video);
        const order = parseMp4Boxes(bytes).map((b) => b.type);
        // A finalized (non-fragmented) faststart mp4: moov ahead of mdat, no moof.
        expect([
          ["ftyp", "moov", "free", "mdat"],
          ["ftyp", "moov", "mdat"],
        ]).toContainEqual(order);
        expect(mvhdDuration(bytes)).toBeGreaterThan(0);
        expect(Array.from(out.poster.slice(0, 4))).toEqual(PNG_MAGIC);
        expect(out.sampledFrames).toHaveLength(3);
        for (const frame of out.sampledFrames) {
          expect(Array.from(frame.slice(0, 4))).toEqual(PNG_MAGIC);
          const img = await loadImage(Buffer.from(frame));
          expect(img.width).toBe(108);
          expect(img.height).toBe(192);
        }
        const poster = await loadImage(Buffer.from(out.poster));
        expect(poster.width).toBe(108);
        expect(poster.height).toBe(192);
        expect(out.logoApplied).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("rejects when durationSec * fps yields fewer than 2 frames", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({}),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(
      compositor.compositeVideo(videoRequest({ durationSec: 0.05, fps: 12 })),
    ).rejects.toThrow(/at least 2 frames/);
  });

  test.each([0, 61, 12.5, Number.POSITIVE_INFINITY, Number.NaN, "12"] as const)(
    "rejects fps %s with a named validation error",
    async (fps) => {
      const compositor = new CanvasFfmpegVideoCompositor({
        spawn: fakeFfmpeg({}),
        ffmpegPath: "/opt/ffmpeg",
        inputs: fsInputs(projectRoot()),
      });
      await expect(
        compositor.compositeVideo(videoRequest({ fps: fps as unknown as number })),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(VideoCompositeValidationError);
        expect((error as Error).name).toBe("VideoCompositeValidationError");
        expect((error as Error).message).toMatch(/fps must be an integer in \[1, 60\]/);
        return true;
      });
    },
  );

  test.each([0, -1, 60.5, Number.POSITIVE_INFINITY, Number.NaN, "2"] as const)(
    "rejects durationSec %s",
    async (durationSec) => {
      const compositor = new CanvasFfmpegVideoCompositor({
        spawn: fakeFfmpeg({}),
        ffmpegPath: "/opt/ffmpeg",
        inputs: fsInputs(projectRoot()),
      });
      await expect(
        compositor.compositeVideo(videoRequest({ durationSec: durationSec as unknown as number })),
      ).rejects.toThrow(/durationSec must be a finite number in \(0, 60\]/);
    },
  );

  test.each([2, -0.1, Number.NaN, "x"] as const)("rejects sampleAt value %s", async (t) => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({}),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(
      compositor.compositeVideo(videoRequest({ sampleAt: [t as unknown as number] })),
    ).rejects.toThrow(/sampleAt values must be finite numbers in \[0, 1\]/);
  });

  test("rejects a non-array sampleAt", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({}),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(
      compositor.compositeVideo(videoRequest({ sampleAt: 0.5 as unknown as number[] })),
    ).rejects.toThrow(/sampleAt must be an array/);
  });

  test("de-duplicates and sorts sampleAt before sampling frames", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({}),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    const out = await compositor.compositeVideo(videoRequest({ sampleAt: [1, 0.5, 0, 0.5, 1] }));
    expect(out.sampledFrames).toHaveLength(3);
    const sorted = await compositor.compositeVideo(videoRequest({ sampleAt: [0, 0.5, 1] }));
    expect(out.sampledFrames.map((f) => Buffer.from(f).toString("hex"))).toEqual(
      sorted.sampledFrames.map((f) => Buffer.from(f).toString("hex")),
    );
  });

  test("accepts the boundary values fps 60 and durationSec 60", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({}),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(
      compositor.compositeVideo(videoRequest({ fps: 1, durationSec: 60, sampleAt: [] })),
    ).resolves.toBeTruthy();
    expect(MAX_FPS).toBe(60);
    expect(MAX_DURATION_SEC).toBe(60);
  });

  test("rejects when ffmpeg-static path is missing", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({}),
      ffmpegPath: null,
      inputs: fsInputs(projectRoot()),
    });
    await expect(compositor.compositeVideo(videoRequest())).rejects.toThrow(
      /ffmpeg-static binary is not available/,
    );
  });

  test("rejects when ffmpeg stdio pipes are missing", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({ missingStdio: true }),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(compositor.compositeVideo(videoRequest())).rejects.toThrow(
      /stdio pipes were not created/,
    );
  });

  test("rejects a non-zero ffmpeg exit with a redacted stderr tail and no absolute paths", async () => {
    const stderr = `${"x".repeat(9_000)} failed at /opt/ffmpeg/libx264 and /usr/local/bin/helper`;
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({ code: 1, stderr }),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(compositor.compositeVideo(videoRequest())).rejects.toSatisfy((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      expect(message.length).toBeLessThanOrEqual(4_000);
      expect(message).toMatch(/failed at/);
      expect(message).not.toContain("/opt/ffmpeg");
      expect(message).not.toMatch(/(?:^|[\s'"])\//);
      return true;
    });
  });

  test("redacts before taking the tail so a path cut by the 4000-char window cannot leak", async () => {
    const stderr = `${"x".repeat(3_995)} /var/secret/lib/x264 end`;
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({ code: 1, stderr }),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(compositor.compositeVideo(videoRequest())).rejects.toSatisfy((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      expect(message.endsWith("<path> end")).toBe(true);
      expect(message).not.toContain("secret");
      return true;
    });
  });

  test("leaves lone slashes, fractions, and single-segment roots alone", async () => {
    const stderr =
      "libavutil 58. 2.100 / 58. 2.100 fps=30000/1001 root=/tmp bad=/opt/ffmpeg/x C:\\Users\\me\\clip";
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({ code: 1, stderr }),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(compositor.compositeVideo(videoRequest())).rejects.toThrow(
      "libavutil 58. 2.100 / 58. 2.100 fps=30000/1001 root=/tmp bad=ffmpeg/x <path>",
    );
  });

  test("names the exit code when stderr is empty", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({ code: 3, stderr: "" }),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(compositor.compositeVideo(videoRequest())).rejects.toThrow(/ffmpeg exited 3/);
  });

  test("redacts a spawn error Error and a non-Error", async () => {
    const asError = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({ error: new Error("spawn /opt/ffmpeg ENOENT") }),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(asError.compositeVideo(videoRequest())).rejects.toSatisfy((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toMatch(/ENOENT/);
      expect(message).not.toContain("/opt/ffmpeg");
      return true;
    });

    const asString = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({ error: "spawn exploded" }),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(asString.compositeVideo(videoRequest())).rejects.toThrow(/spawn exploded/);
  });

  test("surfaces a write Error after ffmpeg exits 0", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({
        throwOnWrite: new Error("write /opt/ffmpeg failed"),
        alreadyKilled: true,
        closeOnWriteThrow: 0,
      }),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(compositor.compositeVideo(videoRequest())).rejects.toSatisfy((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toMatch(/write ffmpeg failed/);
      expect(message).not.toContain("/opt/ffmpeg");
      return true;
    });
  });

  test("surfaces a non-Error write failure after ffmpeg exits 0", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({ throwOnWrite: "pipe broke", alreadyKilled: true, closeOnWriteThrow: 0 }),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(compositor.compositeVideo(videoRequest())).rejects.toThrow(/pipe broke/);
  });

  test("kills ffmpeg when a write throws and the process is still alive", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({ throwOnWrite: new Error("epipe"), alreadyKilled: false }),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(compositor.compositeVideo(videoRequest())).rejects.toThrow();
  });

  test("waits for stdin drain when write returns false", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({ writeFalse: true }),
      ffmpegPath: "/opt/ffmpeg",
      fontFamily: "Inter",
      inputs: fsInputs(projectRoot()),
    });
    const out = await compositor.compositeVideo(videoRequest({ sampleAt: [] }));
    expect(Buffer.from(out.video).includes(Buffer.from("ftyp"))).toBe(true);
    expect(out.sampledFrames).toEqual([]);
  });

  test("reports logoApplied false when the logo is missing", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({}),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    const out = await compositor.compositeVideo(
      videoRequest({ logoPath: "assets/inputs/missing-logo.png" }),
    );
    expect(out.logoApplied).toBe(false);
  });

  test("defaults ffmpegPath to ffmpeg-static when omitted", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({}),
      inputs: fsInputs(projectRoot()),
    });
    if (!ffmpegStatic) {
      await expect(compositor.compositeVideo(videoRequest())).rejects.toThrow(
        /ffmpeg-static binary is not available/,
      );
      return;
    }
    const out = await compositor.compositeVideo(videoRequest({ sampleAt: [] }));
    expect(out.video.byteLength).toBeGreaterThan(0);
  });

  test("kills a hung ffmpeg after encodeTimeoutMs, escalates to SIGKILL, and rejects only once the child has closed", async () => {
    const signals: NodeJS.Signals[] = [];
    let closed = false;
    const spawn: FfmpegSpawn = (command, args, options) => {
      // Exits only on SIGKILL — SIGTERM is ignored, as a wedged encoder would.
      const inner = fakeFfmpeg({ hang: true, signals, closeOnSignal: "SIGKILL" })(
        command,
        args,
        options,
      );
      inner.once("close", () => {
        closed = true;
      });
      return inner;
    };
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn,
      ffmpegPath: "/opt/ffmpeg",
      encodeTimeoutMs: 40,
      killGraceMs: 20,
      inputs: fsInputs(projectRoot()),
    });
    await expect(compositor.compositeVideo(videoRequest())).rejects.toThrow(
      /ffmpeg encode timed out after 40ms/,
    );
    // The rejection waited for the escalation and the close: no live child is left behind.
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(closed).toBe(true);

    // Gate released: two healthy encodes still run concurrently afterwards.
    const healthy = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({}),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await expect(
      Promise.all([
        healthy.compositeVideo(videoRequest({ sampleAt: [] })),
        healthy.compositeVideo(videoRequest({ sampleAt: [] })),
      ]),
    ).resolves.toHaveLength(2);
  });

  test("a timed-out encode holds its gate slot until the child closes, so MAX_CONCURRENT_ENCODES is never exceeded", async () => {
    const hungSignals: NodeJS.Signals[][] = [];
    let live = 0;
    let maxLive = 0;
    let liveWhenHealthySpawned = -1;
    const track = (proc: ReturnType<FfmpegSpawn>): ReturnType<FfmpegSpawn> => {
      live += 1;
      maxLive = Math.max(maxLive, live);
      proc.once("close", () => {
        live -= 1;
      });
      return proc;
    };
    const hung: FfmpegSpawn = (command, args, options) => {
      const signals: NodeJS.Signals[] = [];
      hungSignals.push(signals);
      return track(
        fakeFfmpeg({ hang: true, signals, closeOnSignal: "SIGKILL" })(command, args, options),
      );
    };
    const healthySpawn: FfmpegSpawn = (command, args, options) => {
      liveWhenHealthySpawned = live;
      return track(fakeFfmpeg({})(command, args, options));
    };
    const hungCompositor = new CanvasFfmpegVideoCompositor({
      spawn: hung,
      ffmpegPath: "/opt/ffmpeg",
      encodeTimeoutMs: 40,
      killGraceMs: 20,
      inputs: fsInputs(projectRoot()),
    });
    const healthy = new CanvasFfmpegVideoCompositor({
      spawn: healthySpawn,
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });

    // Two hung encodes fill the pool; the healthy one must wait for a real exit.
    const results = await Promise.allSettled([
      hungCompositor.compositeVideo(videoRequest()),
      hungCompositor.compositeVideo(videoRequest()),
      healthy.compositeVideo(videoRequest({ sampleAt: [] })),
    ]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected", "fulfilled"]);
    expect(hungSignals).toEqual([
      ["SIGTERM", "SIGKILL"],
      ["SIGTERM", "SIGKILL"],
    ]);
    expect(maxLive).toBe(MAX_CONCURRENT_ENCODES);
    // The healthy child spawned only after at least one hung child had closed.
    expect(liveWhenHealthySpawned).toBeLessThan(MAX_CONCURRENT_ENCODES);
  });

  test("does not SIGKILL a child that exits on SIGTERM", async () => {
    const signals: NodeJS.Signals[] = [];
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({ hang: true, signals, closeOnSignal: "SIGTERM" }),
      ffmpegPath: "/opt/ffmpeg",
      encodeTimeoutMs: 30,
      killGraceMs: 10,
      inputs: fsInputs(projectRoot()),
    });
    await expect(compositor.compositeVideo(videoRequest())).rejects.toThrow(/timed out/);
    await new Promise((r) => setTimeout(r, 30));
    expect(signals).toEqual(["SIGTERM"]);
  });

  test("times out when frames are written but ffmpeg never closes", async () => {
    // The hung fake drains stdin, so every frame is written before the wait on close.
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({ hang: true, closeOnSignal: "SIGKILL" }),
      ffmpegPath: "/opt/ffmpeg",
      encodeTimeoutMs: 60,
      killGraceMs: 5,
      inputs: fsInputs(projectRoot()),
    });
    await expect(compositor.compositeVideo(videoRequest())).rejects.toThrow(/timed out after 60ms/);
  });

  test("exposes the default timeout constants", () => {
    expect(DEFAULT_ENCODE_TIMEOUT_MS).toBe(120_000);
    expect(DEFAULT_KILL_GRACE_MS).toBe(2_000);
  });

  test("limits overlapping encodes to MAX_CONCURRENT_ENCODES", async () => {
    let active = 0;
    let maxActive = 0;
    const spawn: FfmpegSpawn = (command, args, options) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const inner = fakeFfmpeg({ delayMs: 80 })(command, args, options);
      inner.once("close", () => {
        active -= 1;
      });
      return inner;
    };
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn,
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await Promise.all([
      compositor.compositeVideo(videoRequest()),
      compositor.compositeVideo(videoRequest()),
      compositor.compositeVideo(videoRequest()),
    ]);
    expect(MAX_CONCURRENT_ENCODES).toBe(2);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(maxActive).toBe(2);
  });

  test("a failing mkdtemp releases the gate", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({}),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    fsHook.mkdtemp = async () => {
      throw new Error("simulated mkdtemp failure");
    };

    await expect(compositor.compositeVideo(videoRequest())).rejects.toThrow(
      "simulated mkdtemp failure",
    );
    fsHook.mkdtemp = undefined;

    let active = 0;
    let maxActive = 0;
    const spawn: FfmpegSpawn = (command, args, options) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const inner = fakeFfmpeg({ delayMs: 40 })(command, args, options);
      inner.once("close", () => {
        active -= 1;
      });
      return inner;
    };
    const healthy = new CanvasFfmpegVideoCompositor({
      spawn,
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    await Promise.all([
      healthy.compositeVideo(videoRequest({ sampleAt: [] })),
      healthy.compositeVideo(videoRequest({ sampleAt: [] })),
    ]);
    expect(maxActive).toBe(MAX_CONCURRENT_ENCODES);
  });

  test("passes the key beat's mid-window as the poster copy clock, for every motion kind (D7)", async () => {
    const timeline: CopyTimeline = {
      beats: [
        { text: "Alpha", weight: 2 },
        { text: "Beta", weight: 3 },
      ],
      transition: "fade",
      keyBeat: 2,
    };
    const durationSec = 3;
    const fps = 4;

    for (const kind of MOTION_KINDS) {
      const compositor = new CanvasFfmpegVideoCompositor({
        spawn: fakeFfmpeg({}),
        ffmpegPath: "/opt/ffmpeg",
        inputs: fsInputs(projectRoot()),
      });
      const spy = vi.spyOn(NodeCanvasCompositor, "draw").mockClear();
      const req = videoRequest({ motion: kind, durationSec, fps, timeline });
      const result = await compositor.compositeVideo(req);

      const calls = spy.mock.calls as Array<
        [unknown, unknown, number, MotionKind?, number?, number?]
      >;
      // frames, poster, and sampled frames — nothing else draws (D7).
      expect(calls).toHaveLength(durationSec * fps + 1 + req.sampleAt.length);
      const posterCall = calls[durationSec * fps];
      if (!posterCall) throw new Error("missing poster draw call");

      // The poster: pose clock at restT(kind), copy clock on the key beat's mid-window,
      // effect clock settled (1) so a restT = 0 kind never samples the entrance (H4).
      const key = resolveTimeline(timeline, durationSec)[1];
      expect(posterCall[2]).toBe(restT(kind));
      expect(posterCall[4]).toBe((key.startT + key.endT) / 2);
      expect(posterCall[5]).toBe(1);

      // Frames and samples drive copy by the pose clock alone — no copyT, no effectT.
      for (const call of calls.slice(0, durationSec * fps)) {
        expect(call[4]).toBeUndefined();
        expect(call[5]).toBeUndefined();
      }
      for (const call of calls.slice(durationSec * fps + 1)) {
        expect(call[4]).toBeUndefined();
        expect(call[5]).toBeUndefined();
      }
      expect(result.poster.byteLength).toBeGreaterThan(0);
    }
  });

  test("keeps the poster on the legacy path when the request has no timeline (D10)", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({}),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    const spy = vi.spyOn(NodeCanvasCompositor, "draw");
    const durationSec = 2;
    const fps = 12;
    await compositor.compositeVideo(videoRequest({ durationSec, fps }));

    const calls = spy.mock.calls as Array<
      [unknown, unknown, number, MotionKind?, number?, number?]
    >;
    const posterCall = calls[durationSec * fps];
    if (!posterCall) throw new Error("missing poster draw call");
    expect(posterCall[4]).toBeUndefined();
    expect(posterCall[5]).toBe(1);
  });

  test("ken-burns-out poster settles the effect clock: each kind matches the effect-less poster, a mid-clip sample does not", async () => {
    // Mutation: pass the motion t (restT = 0) as the poster's effect clock
    // instead of 1 → the poster pins fail; the mid-clip sample stays green.
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({}),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    const base = {
      motion: "ken-burns-out" as MotionKind,
      durationSec: 2,
      fps: 12,
      sampleAt: [0.05],
    };
    const plain = await compositor.compositeVideo(videoRequest(base));
    for (const kind of TEXT_EFFECT_VALUES) {
      const out = await compositor.compositeVideo(
        videoRequest({ ...base, style: { textEffect: kind } }),
      );
      expect(Buffer.from(out.poster).equals(Buffer.from(plain.poster))).toBe(true);
      expect(Buffer.from(out.sampledFrames[0]).equals(Buffer.from(plain.sampledFrames[0]))).toBe(
        false,
      );
    }
  });

  test.skipIf(!ffmpegOk)(
    skipReason ??
      "a styled letterSpacing reaches the sampled frames of a TIMELINE clip — the ctx-state control cannot drop on the video path (F5a/T5)",
    async () => {
      // The timeline path measures on a throwaway 1×1 context and drawBeat
      // re-sets ctx.font per frame; a spacing applied only on the still would
      // render identical video bytes. Real encode, real sampled frames.
      const compositor = new CanvasFfmpegVideoCompositor({ inputs: fsInputs(projectRoot()) });
      const timeline: CopyTimeline = {
        beats: [{ text: "Stay wild", weight: 1 }],
        transition: "cut",
        keyBeat: 1,
      };
      const base = {
        durationSec: 2,
        fps: 12,
        motion: "headline-rise" as MotionKind,
        sampleAt: [0.5],
        timeline,
      };
      const spaced = await compositor.compositeVideo(
        videoRequest({ ...base, style: { letterSpacing: 0.2 } }),
      );
      const plain = await compositor.compositeVideo(videoRequest({ ...base }));
      expect(spaced.sampledFrames).toHaveLength(1);
      expect(Buffer.from(spaced.sampledFrames[0]).equals(Buffer.from(plain.sampledFrames[0]))).toBe(
        false,
      );
      // The poster rides the same prepared style through the timeline draw.
      expect(Buffer.from(spaced.poster).equals(Buffer.from(plain.poster))).toBe(false);
    },
  );

  test.skipIf(!ffmpegOk)(
    skipReason ??
      "each text effect reaches a REAL encode: mid-entrance frames differ from the plain brief, the rest pose does not (T6/F2)",
    async () => {
      // One draw path serves static and video (F2), so the effect rides the
      // shared draw — but it is PROVEN here on real encoded output: the
      // sampled mid-entrance frame must differ from the plain brief's, and the
      // poster (drawn at restT = 1) must be byte-identical to it (H4/D54) —
      // a brief with no effect IS today's bytes.
      const compositor = new CanvasFfmpegVideoCompositor({ inputs: fsInputs(projectRoot()) });
      const base = {
        durationSec: 2,
        fps: 12,
        motion: "ken-burns-in" as MotionKind,
        sampleAt: [0.05],
      };
      const plain = await compositor.compositeVideo(videoRequest({ ...base }));
      for (const kind of TEXT_EFFECT_VALUES) {
        const out = await compositor.compositeVideo(
          videoRequest({ ...base, style: { textEffect: kind } }),
        );
        expect(out.sampledFrames).toHaveLength(1);
        expect(Buffer.from(out.sampledFrames[0]).equals(Buffer.from(plain.sampledFrames[0]))).toBe(
          false,
        );
        expect(Buffer.from(out.poster).equals(Buffer.from(plain.poster))).toBe(true);
      }
    },
  );

  test.skipIf(!ffmpegOk)(
    skipReason ?? "renders a 4:5 canvas at its exact 1080x1350 dimensions in a REAL encode",
    async () => {
      const compositor = new CanvasFfmpegVideoCompositor({ inputs: fsInputs(projectRoot()) });
      const result = await compositor.compositeVideo(
        videoRequest({ canvas: { ratio: "4:5" }, pixelSize: undefined }),
      );
      expect(tkhdDimensions(Buffer.from(result.video))).toEqual({ width: 1080, height: 1350 });
      const poster = await loadImage(Buffer.from(result.poster));
      expect(poster.width).toBe(1080);
      expect(poster.height).toBe(1350);
    },
  );

  // VT2 end to end: the template's trimmed video layers ride the same request
  // `template` the use cases pass, so `compositeVideo`/`compositeFrame` must
  // honour each span — painted inside `[startT, endT)` (closed at t = 1 when
  // endT === 1), cleared outside, with no stale pixels on the reused canvas.
  const spannedTemplate = (): BriefTemplate => ({
    id: "tpl-spanned-video",
    version: 1,
    creativeType: "video",
    unit: "standard-web",
    layers: [
      {
        id: "video-a",
        kind: "video",
        span: { startT: 0, endT: 0.5 },
        frame: { x: 0, y: 0, w: 0.5, h: 1, anchor: "middle" },
      },
      {
        id: "video-b",
        kind: "video",
        span: { startT: 0.25, endT: 0.75 },
        frame: { x: 0.5, y: 0, w: 0.5, h: 1, anchor: "middle" },
      },
      { id: "animated-text", kind: "animated-text" },
    ] satisfies readonly CreativeTemplateLayer[],
  });

  const solidGround = (color: string): Uint8Array => {
    const c = createCanvas(64, 64);
    c.getContext("2d").fillStyle = color;
    c.getContext("2d").fillRect(0, 0, 64, 64);
    return c.toBuffer("image/png");
  };

  /** Decode one sampled PNG and read a single pixel. */
  const pixelAt = async (png: Uint8Array, x: number, y: number) => {
    const img = await loadImage(Buffer.from(png));
    const c = createCanvas(img.width, img.height);
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(x, y, 1, 1).data;
  };

  // A video layer paints the request's background raster, so this colour IS the
  // video content. It is one nothing else in the frame draws (not black, grey,
  // the brand colour or headline white).
  const VIDEO_RGBA = [200, 50, 20, 255];

  // Sample points sit in each half's interior (x = 27 / 81 on the 108px
  // canvas) at y = 60 — above the bottom-anchored headline and clear of the
  // (absent) shade gradient, so a cleared rect reads alpha 0 exactly.
  const spannedRequest = (over: Partial<VideoCompositeRequest> = {}): VideoCompositeRequest =>
    videoRequest({
      background: solidGround("#c83214"),
      template: spannedTemplate(),
      ...over,
    });

  test("compositeVideo paints spanned video layers only inside their windows, with no stale pixels across the reused canvas", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({}),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    const out = await compositor.compositeVideo(spannedRequest({ sampleAt: [0, 0.3, 0.6, 0.9] }));
    expect(out.sampledFrames).toHaveLength(4);

    // t = 0: only video-a (span [0, 0.5)) is live; video-b is span-excluded
    // and cleared, not merely absent.
    let left = await pixelAt(out.sampledFrames[0], 27, 60);
    expect([...left]).toEqual(VIDEO_RGBA);
    let right = await pixelAt(out.sampledFrames[0], 81, 60);
    expect(right[3]).toBe(0);

    // t = 0.3: both spans cover.
    left = await pixelAt(out.sampledFrames[1], 27, 60);
    expect([...left]).toEqual(VIDEO_RGBA);
    right = await pixelAt(out.sampledFrames[1], 81, 60);
    expect([...right]).toEqual(VIDEO_RGBA);

    // t = 0.6: video-a left its span — its earlier paint must be GONE from
    // the reused canvas (the pre-loop clear), video-b still paints.
    left = await pixelAt(out.sampledFrames[2], 27, 60);
    expect(left[3]).toBe(0);
    right = await pixelAt(out.sampledFrames[2], 81, 60);
    expect([...right]).toEqual(VIDEO_RGBA);

    // t = 0.9: neither span covers (video-a ended, video-b is half-open).
    left = await pixelAt(out.sampledFrames[3], 27, 60);
    expect(left[3]).toBe(0);
    right = await pixelAt(out.sampledFrames[3], 81, 60);
    expect(right[3]).toBe(0);
  });

  test("compositeFrame honours the spans: mid-window picks the live layer, t = 1 clears both", async () => {
    const compositor = new CanvasFfmpegVideoCompositor({
      spawn: fakeFfmpeg({}),
      ffmpegPath: "/opt/ffmpeg",
      inputs: fsInputs(projectRoot()),
    });
    // atSec = 1 of 2s → frame 12/24 → t ≈ 0.52: video-a out of span, video-b in.
    const mid = await compositor.compositeFrame(spannedRequest(), 1);
    const midLeft = await pixelAt(mid.image, 27, 60);
    expect(midLeft[3]).toBe(0);
    const midRight = await pixelAt(mid.image, 81, 60);
    expect([...midRight]).toEqual(VIDEO_RGBA);

    // atSec = durationSec → t = 1: neither span covers (neither endT is 1).
    const end = await compositor.compositeFrame(spannedRequest(), 2);
    expect((await pixelAt(end.image, 27, 60))[3]).toBe(0);
    expect((await pixelAt(end.image, 81, 60))[3]).toBe(0);
  });

  test.skipIf(!ffmpegOk)(
    skipReason ??
      "trimmed video spans survive a REAL encode: sampled frames show each window, and mvhd duration matches the full clip",
    async () => {
      const compositor = new CanvasFfmpegVideoCompositor({ inputs: fsInputs(projectRoot()) });
      const out = await compositor.compositeVideo(
        spannedRequest({ durationSec: 2, fps: 12, sampleAt: [0, 0.3, 0.6, 0.9] }),
      );
      // Valid finalized mp4, duration 2s of 24 encoded frames (2 * 12).
      const bytes = Buffer.from(out.video);
      expect(parseMp4Boxes(bytes).map((b) => b.type)).toContain("moov");
      expect(Math.abs(mvhdSeconds(bytes) - 2)).toBeLessThan(0.05);

      // The windows match the fake-encode assertions above, on real frames.
      expect((await pixelAt(out.sampledFrames[0], 27, 60))[3]).toBe(255);
      expect((await pixelAt(out.sampledFrames[0], 81, 60))[3]).toBe(0);
      expect((await pixelAt(out.sampledFrames[1], 27, 60))[3]).toBe(255);
      expect((await pixelAt(out.sampledFrames[1], 81, 60))[3]).toBe(255);
      expect((await pixelAt(out.sampledFrames[2], 27, 60))[3]).toBe(0);
      expect((await pixelAt(out.sampledFrames[2], 81, 60))[3]).toBe(255);
      expect((await pixelAt(out.sampledFrames[3], 27, 60))[3]).toBe(0);
      expect((await pixelAt(out.sampledFrames[3], 81, 60))[3]).toBe(0);

      expect(Array.from(out.poster.slice(0, 4))).toEqual(PNG_MAGIC);
    },
  );
});
