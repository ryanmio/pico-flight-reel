/** A reel as a video file, made in the browser.
 *
 * A film is usually cut with tools a visitor to a web page does not have. What a browser does have is a
 * video encoder of its own (WebCodecs), usually the device's hardware one.
 * So this steps the film a frame at a time the way the renderer does
 * (seek, wait for the frame to be whole, copy it), hands each frame to
 * that encoder, and wraps what comes out as an MP4: H.264, 1080 by 1920,
 * which a phone's gallery and every social app take as they are.
 *
 * Nothing leaves the device: the file is made where it will be saved.
 */
import { ArrayBufferTarget, Muxer } from "mp4-muxer";
import type { Reel } from "./scene";

export interface ExportOptions {
  /** Frames a second; 30 without. */
  fps?: number;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

/** Bits a second. A film over a minute gets fewer: the file is put together
 * in memory, and two minutes at the full rate is more than a phone may
 * have to spare. */
const bitrateFor = (seconds: number) => (seconds > 60 ? 8_000_000 : 12_000_000);
/** H.264 at the levels that hold 1080 by 1920 at 30 frames a second, the
 * most capable profile first: High, Main, Baseline. */
const CODECS = ["avc1.640028", "avc1.4d0028", "avc1.42e028", "avc1.640033", "avc1.42e033"];

async function encoderConfig(width: number, height: number, fps: number, bitrate: number): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === "undefined") return null;
  for (const codec of CODECS) {
    const config: VideoEncoderConfig = {
      codec, width, height, framerate: fps, bitrate, avc: { format: "avc" },
    };
    try {
      if ((await VideoEncoder.isConfigSupported(config)).supported) return config;
    } catch {
      // Not a codec this browser knows the name of; try the next.
    }
  }
  return null;
}

/** Whether this browser can make the file at all, so a page can say so
 * before offering to. */
export async function canExport(): Promise<boolean> {
  return (await encoderConfig(1080, 1920, 30, bitrateFor(0))) !== null;
}

/** The whole film as an MP4. The reel is left stopped on its last frame. */
export async function exportMp4(reel: Reel, opts: ExportOptions = {}): Promise<Blob> {
  const fps = opts.fps ?? 30;
  const { width, height } = reel;
  const config = await encoderConfig(width, height, fps, bitrateFor(reel.seconds));
  if (!config) throw new Error("this browser cannot encode video; try Chrome, Edge or Safari");
  reel.stop();
  // With the towns lit, if they are going to be: a film that gained its
  // night lights at frame ninety would show it.
  await reel.lit;

  const frameCanvas = document.createElement("canvas");
  frameCanvas.width = width;
  frameCanvas.height = height;
  const ctx = frameCanvas.getContext("2d", { alpha: false })!;
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: "avc", width, height, frameRate: fps },
    fastStart: "in-memory",
  });
  let failed: Error | null = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => { failed = e; },
  });
  encoder.configure(config);

  const total = Math.round(reel.seconds * fps);
  // Each frame's tiles asked for before it comes: waiting for them was most
  // of the time a film took to save.
  const stopAhead = reel.fetchAhead(1 / fps);
  try {
    for (let i = 0; i < total; i++) {
      if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("cancelled");
      if (failed) throw failed;
      await reel.seek(i / fps);
      reel.capture(ctx);
      const frame = new VideoFrame(frameCanvas, {
        timestamp: Math.round(i * 1e6 / fps), duration: Math.round(1e6 / fps),
      });
      encoder.encode(frame, { keyFrame: i % (2 * fps) === 0 });
      frame.close();
      // Not faster than it can take them: frames waiting are frames held
      // in memory, at eight megabytes each.
      // Told by the encoder where it can, not by a timer: a tab out of
      // sight runs its timers once a second at most.
      while (encoder.encodeQueueSize > 3) {
        await new Promise((r) => {
          if ("ondequeue" in encoder) encoder.addEventListener("dequeue", r, { once: true });
          else setTimeout(r, 4);
        });
      }
      opts.onProgress?.(i + 1, total);
    }
    await encoder.flush();
    if (failed) throw failed;
  } finally {
    stopAhead();
    if (encoder.state !== "closed") encoder.close();
  }
  muxer.finalize();
  return new Blob([muxer.target.buffer], { type: "video/mp4" });
}
