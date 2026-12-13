/** The page: anyone's flight as a film, made and saved in their own
 * browser.
 *
 * It opens on an example flight (src/data/example.json), playing. A visitor gives a callsign, a channel and a launch date (or
 * pastes a tracker link that carries them); the flight is fetched from
 * wspr.live (fetch.ts), played in place of the example (scene.ts), and
 * offered as a video file (export.ts). The address then carries the
 * flight, so a film can be sent to someone as a link ("Copy link"): the
 * page it opens is the film first, playing, with whose it is under it
 * and the form put away behind "Make a reel of your flight".
 *
 * The stage is always 540 by 960 CSS pixels, shrunk or grown to fit by a
 * transform, so what plays is laid out exactly as the 1080 by 1920 that is
 * saved. It is drawn at two canvas pixels each only while it is being
 * saved: played, it is drawn at as many as the screen shows it at, which
 * on a laptop is about half of that, and half the work.
 */
import { act, startAnalytics } from "../pico/analytics";
import { parseUtc } from "../pico/format";
import type { Believed } from "../pico/spoof";
import type { FlightMeta } from "../pico/types";
import type { Units } from "../pico/units";
import { BANDS, bandLabel, bandList, parseBand, type Band } from "./bands";
import { flightCard } from "./card";
import { endingOf, lastHeardMs, QUIET_MS } from "./ending";
import { canExport, exportMp4 } from "./export";
import {
  fetchFlight, MAX_DAYS, metaFor, parseFlightLink, type Fetched, type FlightQuery,
} from "./fetch";
import { createReel, type Reel } from "./scene";
import { startStar } from "./star";

interface Flight {
  meta: FlightMeta;
  data: Believed;
  mine: boolean;
  /** When the flight was read up to, and whether that was short of what
   * was meant: what the film may say of the balloon now (ending.ts). */
  until: number;
  short: boolean;
  /** Said under the film when it is not the whole flight. */
  note?: string;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const HOUR = 3600000;

export function startStudio(
  exampleFlight: { meta: FlightMeta; data: Believed; until?: number } | null,
): void {
  const frame = $("frame");
  const stage = $("stage");
  const veil = $("veil");
  const veilText = $("veil-text");
  const veilBar = $("veil-bar");
  const veilBack = $<HTMLButtonElement>("veil-back");
  const caption = $("caption");
  const form = $<HTMLFormElement>("make");
  const link = $<HTMLInputElement>("f-link");
  const callsign = $<HTMLInputElement>("f-callsign");
  const channel = $<HTMLInputElement>("f-channel");
  const from = $<HTMLInputElement>("f-from");
  const name = $<HTMLInputElement>("f-name");
  const more = $<HTMLDetailsElement>("f-more");
  const bandPick = $<HTMLSelectElement>("f-band");
  // Shortest wavelength last, as a band plan lists them.
  for (const b of (Object.keys(BANDS) as Band[]).sort((x, y) => parseInt(y) - parseInt(x))) {
    bandPick.add(new Option(bandLabel(b), b));
  }
  /** Whether the band showing came from a pasted link, not a hand. */
  let bandFromLink = false;
  const go = $<HTMLButtonElement>("f-go");
  const panel = $("panel");
  const makeNote = $("make-note");
  const thanks = $("thanks");
  const tools = $("tools");
  const save = $<HTMLButtonElement>("save");
  const saveNote = $("save-note");
  const saving = $("saving");
  const savingText = $("saving-text");
  const savingBar = $("saving-bar");
  const cancel = $<HTMLButtonElement>("cancel");
  const saved = $("saved");
  const download = $<HTMLAnchorElement>("download");
  const share = $<HTMLButtonElement>("share");
  const savedSize = $("saved-size");
  const root = $("studio");
  const headline = $("headline");
  const lede = $("lede");
  const own = $("own");
  const ownGo = $<HTMLButtonElement>("own-go");
  const pitch = { title: document.title, headline: headline.innerHTML, lede: lede.innerHTML };

  startAnalytics(() => "reel");
  // ---- a flight is counted once, as made or as watched ----
  /** Nothing is sent from a page no one has touched (pico/analytics.ts),
   * and a film come to by a link is ready before anyone has: its event
   * is held for the first touch, not dropped. These listeners are added
   * after the ones that mark the page human, so they run after them. */
  let touched = false;
  let held: (() => void) | null = null;
  const TOUCHES = ["pointerdown", "keydown", "wheel"];
  const onTouch = (ev: Event) => {
    if (!ev.isTrusted) return;
    touched = true;
    for (const type of TOUCHES) window.removeEventListener(type, onTouch, true);
    held?.();
    held = null;
  };
  for (const type of TOUCHES) {
    window.addEventListener(type, onTouch, { capture: true, passive: true });
  }
  /** The flights already counted on this page. A film made again at a
   * new length, in other units or under a new name is the same flight,
   * and one watched from a link is not then also made. */
  const counted = new Set<string>();
  const count = (q: FlightQuery, days: number) => {
    if (counted.has(flightKey(q))) return;
    counted.add(flightKey(q));
    // "Reel made" is someone making one, from the form; a film opened by
    // a link is "Reel watched". Which it is, is settled now, not at the
    // touch that sends it.
    const name = root.classList.contains("watching") ? "Reel watched" : "Reel made";
    const send = () => act(name, { cs: q.callsign, days });
    if (touched) send(); else held = send;
  };
  const star = startStar();

  // ---- what is showing ----
  let reel: Reel | null = null;
  let exporting: AbortController | null = null;
  const heldAt = new URLSearchParams(location.search).has("at")
    ? Number(new URLSearchParams(location.search).get("at")) || 0 : null;

  // ---- the stage, to fit ----
  /** The film's own resolution, for saving it, and for a frame held to
   * take a still of (&at=). */
  const EXPORT_RATIO = 2;
  /** Canvas pixels to a stage pixel for watching: what the screen shows,
   * in quarters so that dragging a window's edge does not redraw at every
   * pixel of it, and never more than the film has. */
  const playRatio = () => heldAt !== null ? EXPORT_RATIO : Math.min(EXPORT_RATIO, Math.max(0.5,
    Math.ceil(frame.clientWidth / 540 * (window.devicePixelRatio || 1) * 4) / 4));
  const fit = () => {
    stage.style.setProperty("--k", String(frame.clientWidth / 540));
    if (!exporting) reel?.setPixelRatio(playRatio());
  };
  new ResizeObserver(fit).observe(frame);
  fit();
  // A window dragged to a screen of another density is shown at as many
  // more real pixels, or fewer, without changing size on the page.
  const watchDensity = () => matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    .addEventListener("change", () => { fit(); watchDensity(); }, { once: true });
  watchDensity();

  /** Not drawn while it is scrolled out of sight, as on a phone filling
   * in the form under it: picked up where it was when it comes back. */
  let inView = true;
  /** Paused by a click on the film: it stays where it is, in view or not,
   * until clicked again or a new film takes its place. */
  let paused = false;
  new IntersectionObserver((entries) => {
    inView = entries.at(-1)!.isIntersecting;
    if (!reel || exporting || heldAt !== null || paused) return;
    if (inView) reel.play(reel.time); else reel.stop();
  }).observe(frame);

  // ---- play and pause ----
  const playPause = $<HTMLButtonElement>("playpause");
  const setPaused = (p: boolean) => {
    paused = p;
    playPause.classList.toggle("paused", p);
    playPause.setAttribute("aria-label", p ? "Play" : "Pause");
  };
  let unflash = 0;
  playPause.addEventListener("click", () => {
    if (!reel || exporting) return;
    setPaused(!paused);
    if (paused) {
      reel.stop();
      return;
    }
    // A film held on one second (&at=) plays on from it.
    reel.play(reel.time);
    playPause.classList.add("flash");
    clearTimeout(unflash);
    unflash = window.setTimeout(() => playPause.classList.remove("flash"), 250);
  });
  let slot: HTMLElement | null = null;
  let showing: Flight | null = null;
  /** Which request the stage belongs to: a slower one that finishes after
   * a newer one was made is thrown away. */
  let turn = 0;
  let seconds = 30;
  let units: Units = /^en-(US|LR|MM)$/.test(navigator.language) ? "imperial" : "metric";
  let file: File | null = null;
  let fetching: AbortController | null = null;
  /** The flight on the stage, if it is one that was asked for, and how
   * it was made: what a link to this film has to name, and what the form
   * is held against to tell whether the film is out of date. `seconds`
   * and `units` are set only if someone chose them. */
  let made: {
    q: FlightQuery; name: string; key: string; seconds: number;
    s?: number; u?: Units;
    /** The band the flight was found on, which may not be the one asked. */
    band: Band;
  } | null = null;
  /** The spots last fetched, kept so that a new length, units or name
   * rebuilds the film without fetching the flight again. */
  let fetched: { q: string; data: Fetched } | null = null;
  let lengthChosen = false;
  let unitsChosen = false;

  // ---- a link to this film ----
  /** The address of the film showing. It carries a length or units only
   * if someone chose them: left alone, a short flight gets its short
   * film and a reader their own units. */
  const address = (): URLSearchParams | null => {
    if (!made) return null;
    const { q } = made;
    const a = new URLSearchParams({ cs: q.callsign, ch: String(q.channel), from: q.from });
    if (q.to) a.set("to", q.to);
    // Only a band other than 20 m is named: the link then opens on the
    // flight without looking for it on 20 m first.
    if (made.band !== "20m") a.set("band", made.band);
    if (made.name) a.set("name", made.name);
    if (made.s) a.set("s", String(made.s));
    if (made.u) a.set("u", made.u === "metric" ? "km" : "mi");
    return a;
  };
  const setAddress = () => {
    const a = address();
    if (a) history.replaceState(null, "", `?${a}`);
  };
  /** For a browser that keeps its clipboard from a page's script. */
  const copyByHand = (text: string): boolean => {
    const box = document.createElement("textarea");
    box.value = text;
    box.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(box);
    box.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { /* not allowed */ }
    box.remove();
    return ok;
  };
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy-link]")) {
    const label = button.textContent ?? "";
    let back = 0;
    button.addEventListener("click", async () => {
      const a = address();
      if (!a) return;
      const url = `${location.origin}${location.pathname}?${a}`;
      const ok = await navigator.clipboard?.writeText(url).then(() => true, () => false) || copyByHand(url);
      button.textContent = ok ? "Copied" : "Copy from the address bar";
      button.classList.toggle("done", ok);
      clearTimeout(back);
      back = window.setTimeout(() => {
        button.textContent = label;
        button.classList.remove("done");
      }, 2400);
      if (ok) {
        act("Reel link copied", { cs: a.get("cs") });
        copied = true;
        star.prompt();
      }
    });
  }

  // ---- watched through ----
  /** Three films seen to the end, of any flight, and no link copied: the
   * visitor likes it but is not sharing it, so a star is asked for now,
   * on the closing card, not after the usual quiet spell. A copied link
   * has asked already, in its own time. */
  let copied = false;
  let endings = 0;
  function watchedThrough(): void {
    if (++endings === 3 && !copied) star.prompt(true);
  }

  // ---- come by a link ----
  /** The page for someone sent a film: the film, and whose it is. */
  const watch = (id: string) => {
    root.classList.add("watching");
    headline.textContent = `${id}’s flight, as a film.`;
    lede.textContent = "A replay of the flight from its WSPR spots.";
    form.hidden = makeNote.hidden = true;
    own.hidden = false;
    refresh();
  };
  /** And back to the page for making one. */
  const unwatch = (): boolean => {
    if (!root.classList.contains("watching")) return false;
    root.classList.remove("watching");
    headline.innerHTML = pitch.headline;
    lede.innerHTML = pitch.lede;
    form.hidden = makeNote.hidden = false;
    own.hidden = true;
    refresh();
    return true;
  };
  ownGo.addEventListener("click", () => {
    unwatch();
    // Theirs to fill in: the flight they were sent is not their own.
    form.reset();
    form.dataset.to = "";
    bandFromLink = false;
    more.open = false;
    link.classList.remove("took");
    refresh();
    form.scrollIntoView({ behavior: "smooth", block: "center" });
    link.focus({ preventScroll: true });
  });

  const curtain = (text: string | null, progress: number | null = null, back = false) => {
    veil.hidden = text === null;
    veilText.textContent = text ?? "";
    veilBar.hidden = progress === null;
    veilBar.style.setProperty("--p", String(progress ?? 0));
    veilBack.hidden = !back;
  };

  /** Put a flight on the stage. The reel is built in a box of its own,
   * out of sight, and swapped in whole: the one playing stays up until
   * its replacement has a first frame. */
  async function show(flight: Flight): Promise<void> {
    const my = ++turn;
    const box = document.createElement("div");
    box.className = "slot";
    box.style.visibility = "hidden";
    stage.appendChild(box);
    let made: Reel;
    try {
      made = await createReel({
        container: box,
        meta: flight.meta,
        track: flight.data.track,
        ghosts: flight.data.ghosts,
        spoofed: flight.data.spoofed,
        units,
        seconds,
        // Asked afresh for each film: a page left open overnight must not
        // go on calling yesterday's balloon flying.
        ending: endingOf(flight.data, flight.until, flight.short),
        awaitLights: false,
        pixelRatio: EXPORT_RATIO,
        // Where the film was made, on every film made here. Not from a
        // laptop, where the address would be a port number.
        madeWith: flight.mine && !/^(localhost|127\.|\[::1\])/.test(location.host)
          ? `Made at ${location.host}` : undefined,
        onEnd: watchedThrough,
      });
    } catch (err) {
      box.remove();
      throw err;
    }
    if (my !== turn) {
      made.destroy();
      box.remove();
      return;
    }
    reel?.destroy();
    slot?.remove();
    box.style.visibility = "";
    reel = made;
    slot = box;
    showing = flight;
    setFile(null);
    // An address can hold the film on one second of itself (&at=18.5), to
    // look at a frame or take a still.
    // Held without the play sign over it, which would be in the still.
    if (heldAt !== null) {
      setPaused(false);
      paused = true;
      playPause.setAttribute("aria-label", "Play");
      void reel.seek(heldAt);
      return;
    }
    setPaused(false);
    reel.setPixelRatio(playRatio());
    if (inView) reel.play(); else void reel.seek(0);
  }

  const describe = (f: Flight) => {
    const t = f.data.track;
    const days = (parseUtc(t.at(-1)!.utc).getTime() - parseUtc(t[0]!.utc).getTime()) / (24 * HOUR);
    // Whole days gone by, as the film's own clock counts them.
    const long = days >= 2 ? `${Math.floor(days)} days` : `${Math.floor(days * 24)} hours`;
    const id = [f.meta.callsign, f.meta.flight_id].filter(Boolean).join(" ");
    return `${f.mine ? "" : "Example · "}${id} · ${long} · ${t.length.toLocaleString("en-US")} reports`
      + (f.note ? ` · ${f.note}` : "");
  };

  // ---- the example ----
  const example: Flight | null = exampleFlight && exampleFlight.data.track.length > 1
    // An example saved before it kept the time it was read is taken as
    // read up to its last report.
    ? {
      ...exampleFlight, mine: false, short: false,
      until: exampleFlight.until ?? lastHeardMs(exampleFlight.data),
    } : null;
  const showExample = async () => {
    if (!example) { curtain("Enter a flight to see it here."); return; }
    curtain("Loading…");
    await show(example);
    made = null;
    document.title = pitch.title;
    caption.textContent = describe(example);
    curtain(null);
    tools.hidden = true;
    panel.classList.remove("ready");
    refresh();
  };

  // ---- making one ----
  const fail = (message: string) => {
    go.disabled = false;
    // A link that came to nothing leaves its flight in the form, to be
    // put right.
    unwatch();
    curtain(message, null, true);
  };
  veilBack.addEventListener("click", () => {
    if (showing) curtain(null); else void showExample();
  });

  async function make(q: FlightQuery, flightName: string): Promise<void> {
    fetching?.abort();
    fetching = new AbortController();
    const { signal } = fetching;
    go.disabled = true;
    frame.scrollIntoView({ behavior: "smooth", block: "nearest" });
    let data: Fetched;
    if (fetched?.q === flightKey(q)) {
      // The same flight, made again with a new length, units or name.
      data = fetched.data;
    } else {
      setFile(null);
      curtain("Fetching spots from wspr.live…", 0);
      try {
        data = await fetchFlight(q, (p) => {
          curtain(`Fetching spots through ${p.through} · ${p.fixes.toLocaleString("en-US")} so far`,
            p.done / p.total);
        }, signal);
      } catch (err) {
        if (signal.aborted) return;
        return fail(`wspr.live didn’t respond (${(err as Error).message}). Try again in a minute.`);
      }
      if (signal.aborted) return;
      fetched = { q: flightKey(q), data };
    }
    const t = data.track;
    if (t.length < 2) {
      return fail(`No telemetry found for ${q.callsign} on channel ${q.channel} since ${q.from}, `
        + `on ${bandList()}. Check the channel and launch date.`);
    }
    const span = parseUtc(t.at(-1)!.utc).getTime() - parseUtc(t[0]!.utc).getTime();
    if (span < 2 * HOUR) {
      const minutes = Math.round(span / 60000);
      // Only a balloon heard today is one to come back for.
      return fail(Date.now() - lastHeardMs(data) < QUIET_MS
        ? `Only ${minutes} minutes of data so far. Check back once it has flown longer.`
        : `Only ${minutes} minutes of data found, not enough for a reel. `
          + "Check the channel and launch date.");
    }
    // A short flight makes a short film, unless a length was asked for.
    if (!lengthChosen) setSeconds(span < 36 * HOUR ? 15 : 30);
    const flight: Flight = {
      meta: metaFor({ ...q, band: data.band }, data, flightName), data, mine: true,
      until: data.until, short: data.short !== null,
      // A film that stops short of the flight says so, and why.
      note: data.short === "cap" ? `first ${MAX_DAYS} days only`
        : data.short === "error" ? `through ${data.through} only, wspr.live stopped responding`
        : undefined,
    };
    // What the film is made from, taken as it starts: a choice made while
    // it renders leaves it out of date.
    const built = {
      q, name: flightName, key: wantedKey(q, flightName), seconds,
      s: lengthChosen ? seconds : undefined, u: unitsChosen ? units : undefined,
      band: data.band,
    };
    curtain("Rendering…");
    try {
      await show(flight);
    } catch (err) {
      return fail(`Couldn’t build the reel: ${(err as Error).message}`);
    }
    if (signal.aborted) return;
    curtain(null);
    go.disabled = false;
    tools.hidden = false;
    panel.classList.add("ready");
    caption.textContent = describe(flight);
    made = built;
    refresh();
    setAddress();
    document.title = `${flightCard(address()!)?.id ?? q.callsign} · Pico Flight Reel`;
    count(q, Math.round(span / (24 * HOUR)));
  }

  /** The flight the form names, or null with the first field to put
   * right given the focus (if `focus`). */
  const query = (focus = true): FlightQuery | null => {
    const cs = callsign.value.trim().toUpperCase();
    const ch = Number(channel.value);
    const bad = (field: HTMLInputElement) => { if (focus) field.focus(); return null; };
    if (!/^[A-Z0-9/]{3,10}$/.test(cs)) return bad(callsign);
    if (channel.value.trim() === "" || !Number.isInteger(ch) || ch < 0 || ch > 599) return bad(channel);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from.value)) return bad(from);
    return {
      callsign: cs, channel: ch, band: parseBand(bandPick.value),
      from: from.value, to: form.dataset.to || undefined,
    };
  };
  const nameValue = () => name.value.trim().slice(0, 12);
  /** What needs fetching for a flight, and everything a film is made
   * from: two forms that give the same key make the same film. */
  function flightKey(q: FlightQuery): string {
    return [q.callsign, q.channel, q.band ?? "", q.from, q.to ?? ""].join("|");
  }
  function wantedKey(q: FlightQuery, flightName: string): string {
    return [flightKey(q), flightName, seconds, units].join("|");
  }
  /** The button: "Make reel" until there is a reel of one's own, then
   * out of the way until the form, length or units ask for a different
   * film, when it is back as "Update reel". Nothing is rebuilt until it
   * is pressed. */
  function refresh(): void {
    const q = query(false);
    const current = !!made && !!q && wantedKey(q, nameValue()) === made.key;
    go.textContent = made ? "Update reel" : "Make reel";
    // Someone sent a film has no form to make one from, only its length
    // and units to change.
    go.hidden = current || (!made && root.classList.contains("watching"));
  }
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const q = query();
    if (q) void make(q, nameValue());
  });
  form.addEventListener("input", refresh);
  form.addEventListener("change", refresh);

  /** Fill the form from a tracker link. */
  const fill = (text: string): boolean => {
    const found = parseFlightLink(text);
    if (!found) return false;
    if (found.callsign) callsign.value = found.callsign;
    if (found.channel !== undefined) channel.value = String(found.channel);
    if (found.from) from.value = found.from;
    form.dataset.to = found.to ?? "";
    bandPick.value = found.band ?? "";
    bandFromLink = !!found.band;
    // A band the link chose is shown, not left behind a closed door.
    if (found.band) more.open = true;
    return true;
  };
  link.addEventListener("input", () => {
    link.classList.toggle("took", fill(link.value));
  });
  // A hand-edited date is no longer the link's: nor is its end.
  from.addEventListener("input", () => { form.dataset.to = ""; });
  // Nor is a link's band a hand-typed flight's: that one is looked for
  // from 20 m, like any other. A band picked by hand stays picked.
  for (const field of [callsign, channel]) {
    field.addEventListener("input", () => {
      if (bandFromLink) bandPick.value = "";
      bandFromLink = false;
    });
  }
  bandPick.addEventListener("change", () => { bandFromLink = false; });

  // ---- the film's length and units ----
  const pick = (group: string, value: string) => {
    for (const b of document.querySelectorAll<HTMLButtonElement>(`[data-${group}]`)) {
      b.setAttribute("aria-pressed", String(b.dataset[group] === value));
    }
  };
  function setSeconds(s: number) { seconds = s; pick("seconds", String(s)); }
  // A new length or units waits for "Update reel".
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-seconds]")) {
    b.addEventListener("click", () => {
      lengthChosen = true;
      setSeconds(Number(b.dataset.seconds));
      refresh();
    });
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-units]")) {
    b.addEventListener("click", () => {
      units = b.dataset.units as Units;
      unitsChosen = true;
      pick("units", units);
      refresh();
    });
  }
  pick("seconds", String(seconds));
  pick("units", units);

  // ---- saving it ----
  function setFile(next: File | null) {
    if (download.href.startsWith("blob:")) URL.revokeObjectURL(download.href);
    file = next;
    saved.hidden = download.hidden = thanks.hidden = !next;
    save.hidden = !!next;
    share.hidden = true;
    if (!next) return;
    download.href = URL.createObjectURL(next);
    download.download = next.name;
    savedSize.textContent = `${(next.size / 1e6).toFixed(1)} MB · 1080×1920 · ${made?.seconds ?? seconds}s`;
    share.hidden = !navigator.canShare?.({ files: [next] });
  }

  void canExport().then((ok) => {
    if (ok) return;
    save.disabled = true;
    saveNote.textContent = "This browser can’t export video. Try Chrome, Edge or Safari.";
    saveNote.hidden = false;
  });

  save.addEventListener("click", async () => {
    if (!reel || !showing || exporting) return;
    exporting = new AbortController();
    const made = reel;
    const flight = showing;
    panel.classList.add("busy");
    saving.hidden = false;
    saveNote.hidden = true;
    savingBar.style.setProperty("--p", "0");
    savingText.textContent = "Starting…";
    // A phone that dims and sleeps mid-film stops the film. The browser
    // lets go of this when the tab goes out of sight, so it is asked for
    // again on coming back.
    let awake: WakeLockSentinel | null = null;
    const stayAwake = async () => {
      if (document.hidden || (awake && !awake.released)) return;
      awake = await navigator.wakeLock?.request("screen").catch(() => null) ?? null;
    };
    await stayAwake();
    document.addEventListener("visibilitychange", stayAwake);
    const started = performance.now();
    const pausedAt = made.time;
    made.setPixelRatio(EXPORT_RATIO);
    try {
      const blob = await exportMp4(made, {
        signal: exporting.signal,
        onProgress: (done, total) => {
          savingBar.style.setProperty("--p", String(done / total));
          const left = (performance.now() - started) / done * (total - done) / 1000;
          savingText.textContent = `Frame ${done} of ${total}`
            + (done > 20 ? ` · about ${left < 50 ? `${Math.ceil(left / 5) * 5} s` : `${Math.ceil(left / 60)} min`} left` : "");
        },
      });
      const id = [flight.meta.callsign, flight.meta.flight_id].filter(Boolean).join("-").replace(/[^\w-]/g, "");
      setFile(new File([blob], `${id}-flight-reel.mp4`, { type: "video/mp4" }));
      saved.scrollIntoView({ behavior: "smooth", block: "nearest" });
      act("Reel saved", { seconds: made?.seconds ?? seconds, mb: Math.round(blob.size / 1e6) });
    } catch (err) {
      if (!exporting.signal.aborted) {
        saveNote.textContent = `Export failed: ${(err as Error).message}`;
        saveNote.hidden = false;
      }
    } finally {
      document.removeEventListener("visibilitychange", stayAwake);
      void (awake as WakeLockSentinel | null)?.release();
      exporting = null;
      saving.hidden = true;
      panel.classList.remove("busy");
      if (reel === made) {
        made.setPixelRatio(playRatio());
        // Saving ran it through: one that was paused goes back to the
        // frame it was paused on.
        if (paused) void made.seek(pausedAt); else if (inView) made.play();
      }
    }
  });
  cancel.addEventListener("click", () => exporting?.abort(new Error("cancelled")));
  share.addEventListener("click", async () => {
    if (!file) return;
    try {
      await navigator.share({ files: [file] });
      act("Reel shared");
    } catch {
      // Closed without sharing: nothing to say.
    }
  });

  // ---- an address that names a flight opens on it ----
  // It can ask for a length and units too, which is how scripts/render.mjs
  // sets them. Twenty seconds was once on offer, and links to films of it
  // are still about.
  const asked = new URLSearchParams(location.search);
  if ([15, 20, 30, 60, 120].includes(Number(asked.get("s")))) {
    lengthChosen = true;
    setSeconds(Number(asked.get("s")));
  }
  if (asked.get("u") === "km" || asked.get("u") === "mi") {
    units = asked.get("u") === "km" ? "metric" : "imperial";
    unitsChosen = true;
    pick("units", units);
  }
  if (fill(location.href) && asked.get("from") && callsign.value && channel.value) {
    name.value = (asked.get("name") ?? "").slice(0, 12);
    const q = query();
    if (q) {
      watch([q.callsign, name.value.trim()].filter(Boolean).join(" "));
      void make(q, name.value.trim());
      return;
    }
  }
  void showExample().catch((err) => curtain(`Couldn’t load the example: ${(err as Error).message}`));
}

