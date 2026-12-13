/** The bands a flight is looked for on, and a tracker's channel on each.
 *
 * The decoder (src/pico/) is the dashboard's, which flies 20 m and knows
 * only that band's channel table. A U4B channel is the same thing on every
 * band, though: the same two telemetry characters and the same lane within
 * the WSPR sub-band, with only the minute its cycle starts on moved round
 * (traquito.github.io/js/WSPR.js, GetMinuteListForBand). So another band's
 * channel is made here from the 20 m one, and handed to the same queries
 * and the same decoder. Nothing under src/pico/ is changed for it, and a
 * 20 m flight is fetched by the dashboard's own fetchWindow, as it always
 * was.
 *
 * scripts/channel-check.ts holds this to Traquito's own arithmetic, for
 * every channel of every band here. A band is added by a line in BANDS,
 * once there is a real flight on it to check the result against.
 */
import { channel20m, type Channel } from "../pico/wspr/channels";
import {
  fetchSpots, regularSpotsQuery, telemetryCandidatesQuery, wsprTime,
} from "../pico/wspr/query";
import { decodeWindow, fetchWindow, type DecodedWindow } from "../pico/wspr/track";
import type { TrackPoint } from "../pico/types";

export type Band = "30m" | "20m" | "17m" | "15m" | "12m" | "10m";

interface BandPlan {
  /** wspr.live's code for the band: the megahertz of its frequency. */
  code: number;
  /** The WSPR dial frequency. A lane is a fixed step above it. */
  dialHz: number;
  /** How far Traquito turns the list of start minutes round from 20 m's:
   * each place is a cycle that starts two minutes sooner. */
  rotation: number;
}

export const BANDS: Record<Band, BandPlan> = {
  "30m": { code: 10, dialHz: 10_138_700, rotation: 2 },
  "20m": { code: 14, dialHz: 14_095_600, rotation: 0 },
  "17m": { code: 18, dialHz: 18_104_600, rotation: 3 },
  "15m": { code: 21, dialHz: 21_094_600, rotation: 1 },
  "12m": { code: 24, dialHz: 24_924_600, rotation: 4 },
  "10m": { code: 28, dialHz: 28_124_600, rotation: 2 },
};

/** Every band, the one a flight is taken to be on first, and the rest in
 * the order they are looked on after it: busiest first, by a week of
 * telemetry on wspr.live in December 2026. */
export const BAND_ORDER: Band[] = ["20m", "30m", "17m", "15m", "10m", "12m"];

/** "20, 30, 17, 15, 10 or 12 m": every band, as one phrase. */
export function bandList(): string {
  const n = BAND_ORDER.map((b) => b.replace("m", ""));
  return `${n.slice(0, -1).join(", ")} or ${n.at(-1)} m`;
}

/** "10m" from "10m", "10 M" or "10"; undefined for a band not read here. */
export function parseBand(text: string | null | undefined): Band | undefined {
  const m = /^(\d{1,4})\s*m?$/i.exec((text ?? "").trim());
  const band = m ? `${Number(m[1])}m` : "";
  return band in BANDS ? band as Band : undefined;
}

/** "10 m", as it is written for a reader. */
export const bandLabel = (band: Band) => band.replace("m", " m");

/** A tracker's channel on a band. */
export function channelFor(band: Band, channel: number): Channel {
  const ch = channel20m(channel);
  if (band === "20m") return ch;
  const plan = BANDS[band];
  const startMinute = (ch.startMinute + 10 - 2 * plan.rotation) % 10;
  return {
    ...ch,
    startMinute,
    frequencyHz: ch.frequencyHz - BANDS["20m"].dialHz + plan.dialHz,
    telemetryMinute: (startMinute + 2) % 10,
  };
}

/** Fetch and decode one window of a flight, on its band. */
export async function fetchBandWindow(
  flight: { callsign: string; band: Band; channel: number },
  windowStart: Date, windowEnd: Date, signal?: AbortSignal, context: TrackPoint[] = [],
): Promise<DecodedWindow> {
  if (flight.band === "20m") return fetchWindow(flight, windowStart, windowEnd, signal, context);
  const { code } = BANDS[flight.band];
  const ch = channelFor(flight.band, flight.channel);
  const [regular, telemetry] = await Promise.all([
    fetchSpots(regularSpotsQuery(flight.callsign, code, ch.startMinute, windowStart, windowEnd), signal),
    fetchSpots(telemetryCandidatesQuery(ch.id13, code, ch.telemetryMinute, windowStart, windowEnd), signal),
  ]);
  return decodeWindow(regular, telemetry, [], { channel: ch, context });
}

/** Whether a callsign was heard at all on a band, in its channel's minute,
 * between two instants: one small request, asked before a flight that came
 * to nothing on one band is fetched whole from another. */
export async function heardOn(
  flight: { callsign: string; band: Band; channel: number },
  windowStart: Date, windowEnd: Date, signal?: AbortSignal,
): Promise<boolean> {
  const callsign = flight.callsign.trim().toUpperCase();
  if (!/^[A-Z0-9/]{3,10}$/.test(callsign)) throw new Error(`not a callsign: ${flight.callsign}`);
  const ch = channelFor(flight.band, flight.channel);
  const rows = await fetchSpots(
    "SELECT count() AS n FROM wspr.rx "
    + `WHERE time >= '${wsprTime(windowStart)}' AND time < '${wsprTime(windowEnd)}' `
    + `AND band = ${BANDS[flight.band].code} `
    + `AND tx_sign = '${callsign}' `
    + `AND toMinute(time) % 10 = ${ch.startMinute}`,
    signal,
  ) as unknown as { n: string | number }[];
  return Number(rows[0]?.n ?? 0) > 0;
}
