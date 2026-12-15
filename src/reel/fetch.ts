/** Any flight, from wspr.live, for a reel of it.
 *
 * The dashboard's pages start from a track committed with them and ask
 * wspr.live only for what is newer (its lib/livetrack.ts). This page has no
 * such start: a visitor names a callsign, a channel and a launch date, and
 * the whole flight has to come from wspr.live there and then, in their
 * browser. This is that: the same queries and the same decoder
 * (src/pico/wspr/track.ts), sixteen days at a time from the launch forward, each
 * window decoded with the fixes before it as context, the way the live
 * refresh hands it the bundled track.
 *
 * wspr.live is a free service run by one person, with a limit of twenty
 * requests a minute. A window is two requests. So the windows go out one
 * after another, few enough that the longest flight stays inside the limit,
 * and what has been fetched is kept in the browser: coming back to a
 * flight, or changing the film's length, asks only for what is new.
 *
 * A flight is taken to be on 20 m unless its link says otherwise. One that
 * comes to nothing there is looked for on the other bands (bands.ts)
 * before the page says it was not found: one small request to ask whether
 * the callsign was heard, and the flight fetched from there only if so.
 */
import { parseUtc } from "../pico/format";
import { pruneGhosts, settledGhosts } from "../pico/ghosts";
import { believe, type Believed } from "../pico/spoof";
import type { FlightMeta, GhostPoint, TrackPoint } from "../pico/types";
import { mergeTrack } from "../pico/wspr/track";
import { BAND_ORDER, fetchBandWindow, heardOn, parseBand, type Band } from "./bands";
import { lastHeardMs, QUIET_MS } from "./ending";

export interface FlightQuery {
  callsign: string;
  /** The tracker's U4B channel, 0 to 599. */
  channel: number;
  /** The band to look on first. Left out, that is 20 m. Either way a
   * flight not found there is looked for on the others. */
  band?: Band;
  /** The day it launched, "YYYY-MM-DD", UTC. Nothing before it is asked for. */
  from: string;
  /** The day it ended, for a flight long over; today without. */
  to?: string;
}

export interface Progress {
  /** Windows fetched, and how many there are to fetch at most. */
  done: number;
  total: number;
  fixes: number;
  /** The day the window just fetched ended on. */
  through: string;
}

const DAY = 24 * 60 * 60 * 1000;
/** How much of a flight one window asks for. The telemetry query cannot
 * name the tracker, only its channel's lane and minute, so it brings every
 * flight that shares them: on the busiest of 20 m's, some 7 MB of JSON for
 * a window this long, under 1 MB as sent, and far less on most. Sixteen
 * days makes the longest flight read eight windows, which is as many as go
 * out without a pause: at four days a two-month flight spent a minute
 * waiting for a few megabytes. It is also fewer seams, and a report at a
 * seam is one the inferred tier cannot see both neighbours of. */
const WINDOW_MS = 16 * DAY;
/** The longest flight fetched, from its launch day. */
export const MAX_DAYS = 120;
/** A flight with a launch day and no end is over once nothing has been
 * heard for this long after something was. */
const SILENT_MS = 8 * DAY;
/** With nothing heard at all this far in, the launch day or the channel is
 * wrong, and the rest is not worth asking for. */
const NOTHING_MS = 16 * DAY;
/** Windows that may go out back to back before pacing sets in, and the
 * pace after. Sixteen requests is every window of the longest flight, so
 * the pace is only met by one that is also looked for on a second band. */
const BURST = 8;
const PACE_MS = 7000;

const CACHE = "reel:flight:1:";

interface Kept { track: TrackPoint[]; ghosts: GhostPoint[]; through: number }

function keep(key: string, value: Kept | null): Kept | null {
  try {
    if (value) localStorage.setItem(CACHE + key, JSON.stringify(value));
    else return JSON.parse(localStorage.getItem(CACHE + key) ?? "null") as Kept | null;
  } catch {
    // No storage, or no room in it: the flight is fetched again next time.
  }
  return value;
}

/** A flight as fetched, and whether that is all of it. */
export interface Fetched extends Believed {
  /** Set when the flight goes on past what was fetched: "cap" for one
   * longer than MAX_DAYS, "error" when wspr.live stopped answering part
   * way. Either way the film is of the flight up to `through`, and the
   * page says so. */
  short: "cap" | "error" | null;
  /** The day the fetch reached, "YYYY-MM-DD". */
  through: string;
  /** The instant it reached, in milliseconds: what the flight was looked
   * for up to, which is what says whether it has gone silent (ending.ts). */
  until: number;
  /** The band it was found on. */
  band: Band;
}

/** Fetch and decode a flight, calling `onProgress` after each window.
 * Rejects if wspr.live fails before anything was heard; a failure later
 * returns what there is, marked `short`, since a film of most of a flight
 * beats none. */
export async function fetchFlight(
  q: FlightQuery, onProgress: (p: Progress) => void = () => {}, signal?: AbortSignal,
): Promise<Fetched> {
  const now = Date.now();
  const start = parseUtc(`${q.from} 00:00:00`).getTime();
  if (!Number.isFinite(start)) throw new Error("the launch date is not a date");
  if (start > now) throw new Error("the launch date is in the future");
  const asked = q.to ? parseUtc(`${q.to} 00:00:00`).getTime() + DAY : Infinity;
  // A minute past now: a fix must not be lost to this clock running slow.
  const cap = start + MAX_DAYS * DAY;
  const end = Math.min(asked, now + 60_000, cap);
  if (!(end > start)) throw new Error("the end date is before the launch date");

  // Every request of this fetch is counted in one place, whichever band
  // it is for, so that a second band's are paced with the first's.
  let sent = 0;
  const pace = async () => {
    if (sent++ < BURST) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, PACE_MS);
      signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
  };

  const first = q.band ?? "20m";
  const found = await onBand(first);
  if (found.track.length >= 2) return found;
  // Nothing to make a film of. Before saying so, ask whether the callsign
  // was heard on another band, in this channel's minute there.
  for (const band of BAND_ORDER) {
    if (band === first) continue;
    let heard = false;
    try {
      await pace();
      heard = await heardOn(
        { callsign: q.callsign, band, channel: q.channel },
        new Date(start), new Date(Math.min(end, start + NOTHING_MS)), signal,
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      // The question went unanswered: the flight is as it was found.
    }
    if (!heard) continue;
    const other = await onBand(band);
    if (other.track.length > found.track.length) return other;
  }
  return found;

  /** The flight as it is on one band. */
  async function onBand(band: Band): Promise<Fetched> {
    let short: Fetched["short"] = null;
    // A flight asked for up to a day is kept apart from the same flight
    // asked for whole: what is kept of one must not turn up in the other.
    // Nor one band's in another's; 20 m's is under the name it always had.
    const key = `${q.callsign}:${q.channel}:${q.from}${q.to ? `:${q.to}` : ""}${band === "20m" ? "" : `:${band}`}`;
    const kept = keep(key, null);
    let track = kept?.track ?? [];
    let ghosts = kept?.ghosts ?? [];
    // A day back from where the last visit stopped: the newest slots then
    // were ones the slower stations had yet to report.
    let at = kept ? Math.max(start, Math.min(kept.through, end) - DAY) : start;
    const total = Math.max(1, Math.ceil((end - at) / WINDOW_MS));
    const spec = { callsign: q.callsign, band, channel: q.channel };
    const lastHeard = () => lastHeardMs({ track, ghosts });

    for (let done = 0; at < end; done++) {
      await pace();
      const to = Math.min(at + WINDOW_MS, end);
      try {
        const fresh = await fetchBandWindow(spec, new Date(at), new Date(to), signal, track);
        track = mergeTrack(track, fresh.track);
        ghosts = mergeTrack(ghosts, fresh.ghosts);
      } catch (err) {
        if (signal?.aborted || !track.length) throw err;
        short = "error";
        break;
      }
      at = to;
      keep(key, { track, ghosts, through: Math.min(at, now) });
      onProgress({
        done: done + 1, total, fixes: track.length,
        through: new Date(Math.min(at, now)).toISOString().slice(0, 10),
      });
      const heard = lastHeard();
      if (heard === -Infinity ? at - start >= NOTHING_MS : asked === Infinity && at - heard >= SILENT_MS) break;
      // Still being heard where the fetch has to stop: there is more.
      if (at >= cap && cap < Math.min(asked, now) && at - heard < SILENT_MS) short = "cap";
    }

    // The pass every track goes through on its way to a page: spoofed fixes
    // out, speeds resolved, and the ghosts a fix has since replaced dropped.
    // A tracker with no GPS lock, as at first and last light, sends what it
    // has: no height, no speed, and the square it was last sure of. That
    // is word it is alive, which the slots above have counted, but not
    // somewhere it was.
    const b = believe(track.filter((p) => p.gps_valid), ghosts);
    return {
      ...b,
      ghosts: settledGhosts(pruneGhosts(track, b.ghosts), track, new Date(now)),
      short,
      through: new Date(Math.min(at, now)).toISOString().slice(0, 10),
      until: Math.min(at, now),
      band,
    };
  }
}

/** A flight's header, built from what was asked for and what came back.
 * It is live if it was heard in the last day; what a film says of the
 * balloon now is decided apart, and more carefully (ending.ts). */
export function metaFor(q: FlightQuery, flight: Believed, name = ""): FlightMeta {
  const heard = lastHeardMs(flight);
  return {
    flight_id: name,
    callsign: q.callsign,
    band: q.band ?? "20m",
    channel: q.channel,
    launch_utc: flight.track[0]?.utc.slice(0, 19).replace("T", " ") ?? null,
    end_utc: null,
    launch_lat: null,
    launch_lon: null,
    status: Date.now() - heard < QUIET_MS ? "live" : "closed",
    close_reason: null,
  };
}

/** What a pasted tracker link says about a flight: a WSPR TV address
 * (cs, ch, band, start_date, end_date) or a Traquito one (callsign,
 * channel, band, dtGte, dtLte). Null for text that is not a link with at
 * least a callsign or a channel in it. */
export function parseFlightLink(text: string): Partial<FlightQuery> | null {
  let params: URLSearchParams;
  try {
    params = new URL(text.trim()).searchParams;
  } catch {
    return null;
  }
  const first = (...names: string[]) => names.map((n) => params.get(n)).find((v) => v) ?? null;
  const day = (v: string | null) => /^\d{4}-\d{2}-\d{2}/.exec(v ?? "")?.[0];
  const callsign = first("cs", "callsign", "call")?.trim().toUpperCase();
  const channel = first("ch", "channel");
  const out: Partial<FlightQuery> = {};
  if (callsign && /^[A-Z0-9/]{3,10}$/.test(callsign)) out.callsign = callsign;
  if (channel && /^\d{1,3}$/.test(channel) && Number(channel) < 600) out.channel = Number(channel);
  const from = day(first("start_date", "dtGte", "from"));
  const to = day(first("end_date", "dtLte", "to"));
  if (from) out.from = from;
  if (to) out.to = to;
  const band = parseBand(first("band"));
  if (band) out.band = band;
  return out.callsign || out.channel !== undefined ? out : null;
}
