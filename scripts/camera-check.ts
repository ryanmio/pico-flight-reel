/** Check that the camera never turns faster than it is allowed to
 * (src/reel/camera.ts), on real flights with reversals in them.
 *
 *   npm run camera-check                                the example flight, no network
 *   npm run camera-check -- KR4OGH 206 2026-10-24       any flight, from wspr.live
 *
 * It prints the fastest turn following the balloon's own bearing would
 * ask for, and the fastest the camera makes, and fails if that is over
 * the limit. This exists because the camera once followed the balloon
 * faithfully through a wind change, and the film of it was the planet
 * spinning half round in a few frames.
 */
import { readFileSync } from "node:fs";
import { bearingOf, cameraBearings, MAX_TURN_DEG_S } from "../src/reel/camera";
import { fetchFlight } from "../src/reel/fetch";
import { buildPath } from "../src/reel/flightpath";
import type { Believed } from "../src/pico/spoof";

const [callsign, channel, from] = process.argv.slice(2);
const flight: Believed = callsign && channel && from
  ? await fetchFlight({ callsign: callsign.toUpperCase(), channel: Number(channel), band: "20m", from })
  : JSON.parse(readFileSync(new URL("../src/data/example.json", import.meta.url), "utf8")).data;
const path = buildPath(flight.track, flight.ghosts, flight.spoofed);

const HZ = 60;
let failed = false;
for (const seconds of [15, 20, 30, 60, 120]) {
  // The chase: the film less its closing pull-back (scene.ts, REVEAL_S).
  const frames = Math.round((seconds - 3.4) * HZ) + 1;
  const balloon: number[] = [];
  for (let f = 0; f < frames; f++) {
    const at = path.at(path.startMs + (path.endMs - path.startMs) * f / (frames - 1));
    balloon.push(bearingOf(at.pos, at.heading));
  }
  const fastest = (bearings: number[]) => {
    let worst = 0;
    for (let i = 1; i < bearings.length; i++) {
      const turn = bearings[i]! - bearings[i - 1]!;
      worst = Math.max(worst, Math.abs(Math.atan2(Math.sin(turn), Math.cos(turn))) * 180 / Math.PI * HZ);
    }
    return worst;
  };
  const camera = fastest(cameraBearings(balloon, HZ));
  const ok = camera <= MAX_TURN_DEG_S + 0.01;
  failed ||= !ok;
  console.log(`${seconds} s film: the balloon turns at up to ${fastest(balloon).toFixed(0)} deg/s, `
    + `the camera at ${camera.toFixed(1)} (limit ${MAX_TURN_DEG_S})${ok ? "" : "  <-- over"}`);
}
process.exit(failed ? 1 : 0);
