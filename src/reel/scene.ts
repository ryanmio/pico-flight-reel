/** The reel: a flight replayed from just behind the balloon.
 *
 * A short vertical film of one flight, for sharing. The camera rides
 * behind and above the balloon and looks past it to the horizon, the
 * planet turning underneath at the speed the balloon actually made, and at
 * the end it pulls back until the whole path is in the frame. Everything
 * on screen is the flight's own data: the line is the one the map draws
 * (flightpath.ts), the light is where the sun was (sky.ts), and each thin
 * post under the line is a report that was heard, so a night the tracker
 * slept through is a stretch with none. Beside the balloon is the name of
 * what it is over (places.ts).
 *
 * Height is drawn far taller than it is. A balloon at 12 km over a path
 * thousands of kilometres long is, to scale, on the ground; the reel draws
 * its height many times over, by however much makes the climb and the
 * float read at the speed the film plays. The numbers on screen are the
 * real ones.
 *
 * `seek` puts the film at an instant and resolves once that frame is
 * fully drawn, tiles and all, which is what lets export.ts take it a
 * frame at a time; `play` runs it against the clock for watching.
 */
import { Map as MapGL, type RasterTileSource, setMaxParallelImageRequests, setWorkerUrl } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import { TILE_URL } from "../pico/basemap";
import { parseUtc } from "../pico/format";
import { RECORDS, summarize, type CrossingKey } from "../pico/records";
import type { FlightMeta, GhostPoint, TrackPoint } from "../pico/types";
import * as u from "../pico/units";
import type { Units } from "../pico/units";
import { drawBalloon, fillAt, WIRE_END } from "./balloon";
import { openAhead, type Ahead } from "./ahead";
import { alongBearing, bearingOf, cameraBearings } from "./camera";
import {
  add, buildPath, cross, dot, EARTH_KM, len, lonLat, norm, rotate, scale, slerp, sub,
  sunVector, type FlightPath, type Vec3,
} from "./flightpath";
import placesUrl from "../data/places.json?url";
import { overLine, placeFinder, type PlaceData } from "./places";
import type { Ending } from "./ending";
import { paintHud, type HudState } from "./hud";
import { skyLayer, toGlobe, type Camera } from "./sky";
import { CREDIT, MARBLE_URL } from "./sources";

setWorkerUrl(workerUrl);
// A frame of film wants every tile in view before it is taken, and the
// tile servers speak HTTP/2: more at once is simply sooner.
setMaxParallelImageRequests(48);

export interface ReelOptions {
  container: HTMLElement;
  meta: FlightMeta;
  track: TrackPoint[];
  ghosts: GhostPoint[];
  spoofed?: { utc: string }[];
  units: Units;
  /** Length of the film, in seconds. */
  seconds: number;
  /** Only this many hours from the first fix; the whole flight without. */
  hours?: number;
  /** What the closing frames may say of the balloon now (ending.ts).
   * Without it, nothing: a film is not to call a balloon flying, or
   * lost, on no one's say. */
  ending?: Ending;
  /** A last line under the closing figure, such as where to follow it. */
  cta?: string;
  /** Where the picture of the Earth at night is, if not at the site's
   * own night-lights.jpg (sources.ts); null for a reel with no town
   * lights. */
  lightsUrl?: string | null;
  /** False to start without waiting for that picture: the towns light up
   * when it arrives (`lit`), which is what a page wants: a film playing
   * now, not in a moment. An export waits for `lit` itself. */
  awaitLights?: boolean;
  /** Canvas pixels to a CSS pixel; the screen's own without. A page that
   * means to export sets the container to 540 by 960 and this to 2, so
   * that what plays is the 1080 by 1920 that will be saved. */
  pixelRatio?: number;
  /** A line before the imagery credit at the foot of every frame: where
   * the film was made. */
  madeWith?: string;
  /** Called each time the film, playing, comes to its closing card. */
  onEnd?: () => void;
  /** False for the picture alone, with none of the words and numbers
   * (hud.ts). Those are set for an upright frame and name one flight;
   * the still on the site's link card (scripts/og.mjs) is neither. */
  lettering?: boolean;
}

export interface Reel {
  seconds: number;
  /** Whether the towns are lit: false when the picture of the Earth at
   * night was not asked for, could not be had, or is not here yet. */
  readonly lights: boolean;
  /** Settles once the towns are lit, or it is known that they will not
   * be, with which. */
  lit: Promise<boolean>;
  /** The frame's size in canvas pixels. */
  readonly width: number;
  readonly height: number;
  /** Copy the frame on show, picture and lettering, into a canvas of that
   * size. After `seek`, it is the frame sought. */
  capture(into: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D): void;
  /** The second of film on show. */
  readonly time: number;
  /** Draw at this many canvas pixels to a CSS pixel from now on. Only how
   * sharp it is changes: the layout, and which tiles are fetched, are the
   * same at any. A page draws what it plays at the size it is shown, and
   * at the export's own before saving it. */
  setPixelRatio(ratio: number): void;
  /** Draw the frame at `t` seconds and resolve when it is complete. */
  seek(t: number): Promise<void>;
  /** From now until the function returned is called, `seek` also fetches
   * the tiles of the frames to come, `step` seconds apart, so that each is
   * drawn without waiting. For running through the film in order, faster
   * or slower than it plays: `play` does without. */
  fetchAhead(step: number): () => void;
  /** Run against the clock, from a second of film if given, round and
   * round with a pause on the closing card. */
  play(from?: number): void;
  stop(): void;
  destroy(): void;
}

const RAD = Math.PI / 180;
/** What MapLibre says as each tile settles: arrived, failed, or given up
 * on as the view moved off it. */
const SETTLING = ["data", "error", "dataabort"] as const;
/** Vertical field of view. Wider than MapLibre's default: the horizon
 * curves more and the ground comes past faster. */
const FOV_DEG = 40;
/** The pull-back at the end, in seconds, and how long the clock takes to
 * coast to a stop before it. */
const REVEAL_S = 3.4;
const COAST_S = 0.9;
/** Where things sit in the frame during the chase, as fractions of its
 * height from the top: the horizon, the balloon, and the point on the
 * ground under it. The camera is solved to put them there. */
const AT_HORIZON = 0.285;
const AT_BALLOON = 0.535;
const AT_GROUND = 0.80;

/** How much of the film to come `fetchAhead` has the tiles of, in seconds.
 * Enough that a slow connection is kept busy while frames are drawn. */
const AHEAD_S = 2;

/** The map zoom Esri's imagery comes in over the Blue Marble at
 * (sources.ts). */
const DETAIL_FROM_ZOOM = 6.9;

const smooth = (a: number, b: number, x: number) => {
  const f = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return f * f * (3 - 2 * f);
};
const mix = (a: number, b: number, f: number) => a + (b - a) * f;

/** Angle below the lens axis at a height in the frame. */
function below(frac: number): number {
  return Math.atan((frac - 0.5) * 2 * Math.tan(FOV_DEG * RAD / 2));
}

/** How far along the ground, as an angle at the Earth's centre, a ray
 * leaving an eye at radius r (in Earth radii) at `depression` below level
 * lands. */
function groundReach(r: number, depression: number): number {
  const eta = Math.PI / 2 - depression;
  return Math.asin(Math.min(1, r * Math.sin(eta))) - eta;
}

/** The chase camera for a balloon drawn `heightKm` up: how high the eye
 * is, how far behind, and how far below level it looks, so that horizon,
 * balloon and ground point land at AT_HORIZON, AT_BALLOON and AT_GROUND. */
function chaseFrame(heightKm: number): { eyeKm: number; back: number; tilt: number } {
  const solve = (eyeKm: number) => {
    const r = 1 + eyeKm / EARTH_KM;
    const tilt = Math.acos(1 / r) - below(AT_HORIZON);
    const back = groundReach(r, tilt + below(AT_GROUND));
    const d = tilt + below(AT_BALLOON);
    const rho = r / (Math.tan(d) * Math.sin(back) + Math.cos(back));
    return { tilt, back, drawnKm: (rho - 1) * EARTH_KM };
  };
  let lo = 0.5;
  let hi = 4 * EARTH_KM;
  for (let i = 0; i < 60; i++) {
    const mid = Math.sqrt(lo * hi);
    if (solve(mid).drawnKm < heightKm) lo = mid; else hi = mid;
  }
  const s = solve(hi);
  return { eyeKm: hi, back: s.back, tilt: s.tilt };
}

/** Where the eye is and what it looks at: both as unit vectors on the
 * ground, the eye with a height in km above its own. */
interface Pose { eye: Vec3; eyeKm: number; look: Vec3 }

/** A pose as MapLibre takes a camera: the point at the centre of the
 * screen, and the eye's distance from it as a zoom, with pitch and bearing
 * measured where the centre is, not where the eye is. On a sphere those
 * are different places with different ideas of north and of down, which
 * is why this does not go through
 * calculateCameraOptionsFromCameraLngLatAltRotation: that takes the angles
 * at the eye, and several degrees out of place is the horizon in the
 * wrong third of the frame. `heightPx` is the frame's height. */
function aim(p: Pose, heightPx: number): {
  center: [number, number]; zoom: number; bearing: number; pitch: number;
} {
  const e = scale(p.eye, 1 + p.eyeKm / EARTH_KM);
  const v = sub(e, p.look);
  const dist = len(v);
  const east = norm(cross([0, 0, 1], p.look));
  const north = cross(p.look, east);
  const [lng, lat] = lonLat(p.look);
  // The globe's radius on screen is the world's width over 2 pi, over
  // the cosine of the centre's latitude; the eye sits where the frame's
  // height subtends the field of view.
  const eyePx = 0.5 * heightPx / Math.tan(FOV_DEG * RAD / 2);
  const zoom = Math.log2(eyePx * 2 * Math.PI * Math.cos(lat * RAD) / (512 * dist));
  // From straight above there is no way the eye is facing, and what is
  // left of these two is rounding: north is up, not whatever the noise
  // says.
  const along = -dot(v, north);
  const across = -dot(v, east);
  return {
    center: [lng, lat],
    zoom,
    bearing: Math.hypot(along, across) < 1e-7 * dist ? 0 : Math.atan2(across, along) / RAD,
    pitch: Math.acos(Math.min(1, Math.max(-1, dot(v, p.look) / dist))) / RAD,
  };
}

/** How a pose's eye stands off from what it looks at: by what angle over
 * the ground, and to which side, as a direction along the ground at `at`.
 * The side is carried there from the pose's own look point the short way,
 * as a compass needle would be; null from straight overhead, which has
 * no side. */
function standOff(p: Pose, at: Vec3): { angle: number; side: Vec3 | null } {
  const flat = sub(p.eye, scale(p.look, dot(p.eye, p.look)));
  const off = len(flat);
  const angle = Math.atan2(off, dot(p.eye, p.look));
  if (off < 1e-9) return { angle, side: null };
  let side = scale(flat, 1 / off);
  const axis = cross(p.look, at);
  const s = len(axis);
  if (s > 1e-9) {
    const k = scale(axis, 1 / s);
    const c = dot(p.look, at);
    side = add(add(scale(side, c), scale(cross(k, side), s)), scale(k, dot(k, side) * (1 - c)));
  }
  // Square to the ground again, whatever the rounding did.
  return { angle, side: norm(sub(side, scale(at, dot(side, at)))) };
}

/** Move a point on the ground `angle` radians along a direction tangent
 * to the ground there. */
function travel(p: Vec3, dir: Vec3, angle: number): Vec3 {
  return norm(add(scale(p, Math.cos(angle)), scale(dir, Math.sin(angle))));
}

/** A step for a number on screen, so that it changes no more than
 * `perSecond` times a second at the rate it is moving. */
function stepFor(ratePerSecond: number, perSecond: number, steps: number[]): number {
  return steps.find((s) => ratePerSecond / s <= perSecond) ?? steps.at(-1)!;
}

const CSS = `
.reel { position: relative; overflow: hidden; background: #03060d; }
.reel-map, .reel-draw { position: absolute; inset: 0; width: 100%; height: 100%; }
.reel-draw { pointer-events: none; }
`;

export async function createReel(opts: ReelOptions): Promise<Reel> {
  const { container, meta, units } = opts;
  const first = parseUtc(opts.track[0]!.utc).getTime();
  const path: FlightPath = buildPath(opts.track, opts.ghosts, opts.spoofed ?? [], {
    toMs: opts.hours ? first + opts.hours * 3600000 : undefined,
  });
  const seconds = opts.seconds;
  const chaseS = seconds - REVEAL_S;
  const spanMs = path.endMs - path.startMs;
  const hoursPerSecond = spanMs / 3600000 / chaseS;

  // How much taller than life the height is drawn. The balloon covers
  // `reach` km of ground each second of film; drawn about four tenths of
  // that high, it sits well clear of the ground and the ground still
  // comes past at a speed that reads as flying.
  const reachKm = Math.max(25, path.cruiseKt * 1.852 * hoursPerSecond);
  const peakKm = path.peakAltitudeM / 1000;
  const drawnPeakKm = Math.min(900, Math.max(peakKm * 1.5, 0.42 * reachKm));
  const tall = drawnPeakKm / peakKm;
  // Where the envelope was at its slackest: the first fix, if the flight
  // was heard from the ground up. One first heard already at float has no
  // launch in its track, and taking its first fix for the ground would
  // have the envelope empty and fill with every few hundred metres it
  // rides up and down; no one launches from above 3 km.
  const groundM = Math.min(opts.track[0]!.altitude_m, 3000);
  const floatM = Math.max(meta.float_m ?? 0, path.peakAltitudeM);

  // ---- the page ----
  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.appendChild(style);
  container.classList.add("reel");
  container.innerHTML = `<div class="reel-map"></div><canvas class="reel-draw"></canvas>`;
  const q = <T extends HTMLElement>(sel: string) => container.querySelector<T>(sel)!;
  const mapEl = q<HTMLDivElement>(".reel-map");
  const canvas = q<HTMLCanvasElement>(".reel-draw");
  const ctx = canvas.getContext("2d")!;
  let W = 0;
  let H = 0;
  let dpr = 1;
  let ratio = opts.pixelRatio;
  const resize = () => {
    W = container.clientWidth;
    H = container.clientHeight;
    dpr = ratio ?? (window.devicePixelRatio || 1);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  };
  resize();

  const launched = parseUtc(meta.launch_utc ?? opts.track[0]!.utc);
  // The lettering (hud.ts): what never changes here, the rest each frame.
  const hud: HudState = {
    callsign: meta.callsign,
    flight: meta.flight_id,
    sub: "Pico balloon · launched " + launched.toLocaleDateString("en-US", {
      month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
    }),
    status: "",
    heard: true,
    stats: [],
    over: null,
    end: { show: 0, figure: "", unit: "", lines: [], cta: opts.cta ?? "" },
    credit: opts.madeWith ? `${opts.madeWith} · ${CREDIT}` : CREDIT,
  };

  // ---- the globe ----
  // MapLibre picks a tile's zoom by its size in CSS pixels, so on a dense
  // screen, and in the renderer, it would stretch each over twice as many
  // real ones. Calling the tiles half their size has it fetch a level
  // deeper. Decided once, at the ratio the reel is made at: a page that
  // plays it at less (`setPixelRatio`) still exports it at that. The
  // closing view wants a level deeper again: it is held on screen, and
  // seen from where MapLibre is at its most sparing. That costs four
  // tiles for every one, so it is a layer of its own, off until the
  // camera starts to pull back (`frame`).
  const tileSize = dpr >= 1.5 ? 128 : 256;
  const map = new MapGL({
    container: mapEl,
    interactive: false,
    attributionControl: false,
    fadeDuration: 0,
    minZoom: -2,
    maxPitch: 100,
    renderWorldCopies: false,
    pixelRatio: opts.pixelRatio,
    canvasContextAttributes: { antialias: true, preserveDrawingBuffer: true },
    style: {
      version: 8,
      // Always a sphere: the default globe flattens into Mercator close
      // in, and the reel is close in.
      projection: { type: "vertical-perspective" },
      sources: {
        // `tilesAt` below works out each one's tiles as MapLibre will.
        // The same picture twice: once coarse, a few dozen tiles for the
        // whole planet that are all in hand within a second, and once
        // sharp over it. Played against the clock the camera can outrun
        // the sharp tiles, at the pull-back above all, and where it has
        // MapLibre draws nothing; with the coarse ones under them that
        // is a soft planet for a moment and not a hole in it.
        far: { type: "raster", tiles: [MARBLE_URL], tileSize: 256, maxzoom: 3 },
        marble: { type: "raster", tiles: [MARBLE_URL], tileSize, maxzoom: 8 },
        closing: { type: "raster", tiles: [MARBLE_URL], tileSize: tileSize / 2, maxzoom: 8 },
        basemap: { type: "raster", tiles: [TILE_URL], tileSize, maxzoom: 12 },
      },
      layers: [
        { id: "space", type: "background", paint: { "background-color": "#03060d" } },
        // The pictures of the planet are off until the camera has been put
        // where the film starts (below). MapLibre loads what its opening
        // view needs before it says it is ready, and that view, of nowhere
        // in particular, is never shown.
        { id: "far", type: "raster", source: "far", layout: { visibility: "none" }, paint: {
          "raster-fade-duration": 0, "raster-saturation": 0.1, "raster-contrast": 0.1,
          "raster-brightness-max": 0.94,
        } },
        { id: "marble", type: "raster", source: "marble", layout: { visibility: "none" }, paint: {
          "raster-fade-duration": 0, "raster-saturation": 0.1, "raster-contrast": 0.1,
          "raster-brightness-max": 0.94,
        } },
        { id: "closing", type: "raster", source: "closing", layout: { visibility: "none" }, paint: {
          "raster-fade-duration": 0, "raster-saturation": 0.1, "raster-contrast": 0.1,
          "raster-brightness-max": 0.94,
        } },
        // Esri's imagery over it, close in only.
        { id: "basemap", type: "raster", source: "basemap", minzoom: DETAIL_FROM_ZOOM, layout: { visibility: "none" }, paint: {
          "raster-fade-duration": 0, "raster-saturation": 0.1, "raster-contrast": 0.06,
          "raster-opacity": ["interpolate", ["linear"], ["zoom"],
            DETAIL_FROM_ZOOM, 0, DETAIL_FROM_ZOOM + 0.9, 1],
        } },
      ],
    },
  });
  map.setVerticalFieldOfView(FOV_DEG);
  // Without the night picture the dark side is only dark; `lights` and
  // `lit` on the reel say which it was, for a caller that minds.
  const lightsUrl = opts.lightsUrl === undefined
    ? `${import.meta.env.BASE_URL}night-lights.jpg` : opts.lightsUrl;
  // A film that starts without the picture asks for it once it is up: on
  // a slow connection it is as much to fetch as the film's first frame, and
  // would hold that up.
  let askForLights = () => {};
  const lights = new Promise<HTMLImageElement | null>((resolve) => {
    if (!lightsUrl) return resolve(null);
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    askForLights = () => {
      setTimeout(() => resolve(null), 90000);
      img.src = lightsUrl;
    };
  });
  if (opts.awaitLights !== false) askForLights();
  const places = fetch(placesUrl).then((r) => r.json() as Promise<PlaceData>).then(placeFinder);
  await new Promise<void>((resolve) => { map.once("load", () => resolve()); });

  // What the film is showing: set by `frame`, read by the two renderers.
  let now = 0;
  let camera: Camera | null = null;
  /** Whether there is a film to draw yet: MapLibre may draw the sky while
   * the rest of this is still waiting for the places' names. */
  let ready = false;
  const sky = skyLayer(
    () => ({
      sun: sunVector(flightMs(now)),
      airDepth: Math.max(0.0035, 0.28 * drawnPeakKm / EARTH_KM),
      time: now,
    }),
    (c) => { camera = c; if (!ready) return; draw(); if (opts.lettering !== false) paintHud(ctx, W, H, dpr, hud); },
  );
  map.addLayer(sky);
  let lightsOn = false;
  const lit = lights.then((picture) => {
    if (!picture) return false;
    sky.setLights(picture);
    lightsOn = true;
    map.triggerRepaint();
    return true;
  });
  if (opts.awaitLights !== false) await lit;

  // ---- time ----
  /** The flight's clock at a second of film: steady through the chase,
   * coasting to a stop as the camera starts to pull away. */
  function flightFrac(t: number): number {
    const x = Math.min(1, Math.max(0, t / chaseS));
    const x1 = 1 - COAST_S / chaseS;
    const v = 1 / (x1 + (1 - x1) / 2);
    if (x <= x1) return v * x;
    const r = (x - x1) / (1 - x1);
    return v * x1 + v * (1 - x1) * (r - r * r / 2);
  }
  function flightMs(t: number): number {
    return path.startMs + spanMs * flightFrac(t);
  }

  // ---- the camera ----
  /** The way the camera faces at a second of film: the way the balloon is
   * going, held to a turn a camera would make (camera.ts). */
  const CAMERA_HZ = 60;
  const bearings = (() => {
    const frames = Math.round(chaseS * CAMERA_HZ) + 1;
    const balloon: number[] = [];
    for (let f = 0; f < frames; f++) {
      const at = path.at(flightMs(f / CAMERA_HZ));
      balloon.push(bearingOf(at.pos, at.heading));
    }
    return cameraBearings(balloon, CAMERA_HZ);
  })();
  function cameraHeading(t: number, at: Vec3): Vec3 {
    const f = Math.min(bearings.length - 1, Math.max(0, t * CAMERA_HZ));
    const i = Math.min(bearings.length - 2, Math.floor(f));
    return alongBearing(at, mix(bearings[i]!, bearings[i + 1]!, f - i));
  }

  /** Which side of the track the camera rides on: the one that looks
   * towards the sunrises. Dawn is when the tracker wakes, and from the
   * right side the sun comes up in the frame as it does; from the other
   * it comes up behind the lens. +1 looks left of the heading. */
  const side = (() => {
    let lean = 0;
    let before = 0;
    for (let i = 0; i <= 400; i++) {
      const ms = path.startMs + spanMs * i / 400;
      const s = path.at(ms);
      const sun = sunVector(ms);
      const height = dot(s.pos, sun);
      if (i > 0 && before < 0 && height >= 0) {
        const toSun = norm(sub(sun, scale(s.pos, height)));
        lean += dot(cross(s.heading, toSun), s.pos);
      }
      before = height;
    }
    return lean < 0 ? -1 : 1;
  })();

  function chasePose(t: number): Pose {
    const ms = flightMs(t);
    const s = path.at(ms);
    const heading = cameraHeading(t, s.pos);
    // Close in on the ground, backing off as the balloon climbs.
    const climbed = smooth(0, 1, s.altitudeM / path.peakAltitudeM);
    const f = chaseFrame(drawnPeakKm * mix(0.3, 1, climbed));
    // Off to one side and drifting round, so the height has parallax.
    const swing = side * mix(30, 14, smooth(0, seconds, t)) * RAD;
    const behind = rotate(scale(heading, -1), s.pos, swing);
    const eye = travel(s.pos, behind, f.back);
    // Looking over the balloon's ground point, at where the lens axis
    // lands beyond it.
    const r = 1 + f.eyeKm / EARTH_KM;
    const toBalloon = norm(sub(s.pos, scale(eye, dot(eye, s.pos))));
    const look = travel(eye, toBalloon, groundReach(r, f.tilt));
    return { eye, eyeKm: f.eyeKm, look };
  }

  /** The closing view: the whole path in the frame, the balloon and where
   * it left from above all, from as near as that allows.
   *
   * It looks down on the middle of the path: the point that is nearest to
   * being near all of it. North is up, the one way round a coastline is
   * recognised at a glance, and where there is room the eye stands off to
   * the south, so the planet's edge curves across the top.
   *
   * There is not always room. A point is in view only while the planet is
   * not in the way, which from any height is less than a quarter of the
   * way round from under the eye, and a flight goes further than that:
   * one that ends half a world from where it began has its two ends
   * either side of the planet from anywhere off to one side. So each
   * candidate view is tried for what it actually shows, the planet's own
   * bulk counted, and the eye comes in over the middle, straight above it
   * if need be, until nothing is hidden. For a flight most of the way
   * round the world the middle is near the pole, and the view is the
   * planet from above it with the path a ring: the one picture that shows
   * a lap as a lap, and a half lap with both its ends. There the eye
   * stands off towards the balloon instead, south being every direction,
   * so the balloon is on the near side. */
  const revealPose: Pose = (() => {
    const lift = (i: number): Vec3 => scale(path.pos(i), 1 + path.alt(i) / 1000 * tall / EARTH_KM);
    const end = path.pos(path.count - 1);
    const ground: Vec3[] = [];
    const drawn: Vec3[] = [];
    for (let i = 0; i < path.count; i += 3) {
      ground.push(path.pos(i));
      drawn.push(lift(i));
    }
    ground.push(end);
    drawn.push(lift(path.count - 1));

    // The middle: start from the average and keep stepping towards
    // whichever point is then furthest off, by less each time.
    let sum: Vec3 = [0, 0, 0];
    for (const p of ground) sum = add(sum, p);
    let centre = len(sum) / ground.length < 0.05 ? end : norm(sum);
    const furthest = (from: Vec3) => ground.reduce((a, p) => (dot(from, p) < dot(from, a) ? p : a));
    for (let k = 1; k <= 300; k++) centre = slerp(centre, furthest(centre), 1 / (k + 1));
    // A path that wraps more of the planet than half has no middle to
    // stand over (once round the equator, say): it is seen from over the
    // balloon, with as much of the rest as shows.
    if (dot(centre, furthest(centre)) < Math.cos(88 * RAD)) centre = end;

    // Not the pole itself, though: MapLibre's centre stops at the edge of
    // Mercator, and well before that it draws the planet from coarser
    // tiles the nearer the pole the centre is. So the view looks at a
    // point short of it, on the balloon's side.
    const poleward = Math.asin(centre[2]) / RAD;
    const polar = smooth(50, 74, Math.abs(poleward));
    if (Math.abs(poleward) > 74) {
      const [lon] = lonLat(end);
      const lat = 74 * Math.sign(poleward) * RAD;
      centre = [Math.cos(lat) * Math.cos(lon * RAD), Math.cos(lat) * Math.sin(lon * RAD), Math.sin(lat)];
    }
    const tanV = Math.tan(FOV_DEG * RAD / 2);
    const tanH = tanV * W / H;
    const highestKm = 1.6 * (1 / Math.sin(0.86 * Math.atan(tanH)) - 1) * EARTH_KM;
    const south = norm(sub(scale(centre, centre[2]), [0, 0, 1]));
    const toBalloon = sub(end, scale(centre, dot(centre, end)));
    const near = len(toBalloon) > 1e-6
      ? norm(add(scale(south, 1 - polar), scale(norm(toBalloon), polar))) : south;
    /** The view from `km` up, standing off by `lean` of the most it would.
     * Never from straight above: which way is up is read off the way the
     * eye stands off, and an eye that does not stand off at all turned
     * the planet any way round, upside down as soon as not. `UPRIGHT` is
     * as good as overhead for what it shows, and still says which way. */
    const UPRIGHT = 0.03;
    const poseAt = (c: Vec3, km: number, lean: number): Pose => ({
      eye: travel(c, near, Math.max(lean, UPRIGHT) * Math.min(0.5, 0.4 * km / EARTH_KM)),
      eyeKm: km, look: c,
    });

    /** How a pose shows a point: where in the frame, or null where the
     * planet hides it or it is behind the lens. */
    const shows = (p: Pose) => {
      const e = scale(p.eye, 1 + p.eyeKm / EARTH_KM);
      const fwd = norm(sub(p.look, e));
      // Up the screen is along the ground from under the eye to the
      // point looked at, and north when that is straight down: MapLibre's
      // bearing, as `aim` works it out.
      const over = sub(e, p.look);
      const flat = sub(scale(p.look, dot(over, p.look)), over);
      const east = norm(cross([0, 0, 1], p.look));
      const ahead = len(flat) > 1e-9 ? norm(flat) : cross(p.look, east);
      const right = norm(cross(fwd, ahead));
      const up = cross(right, fwd);
      const clear = dot(e, e) - 1;
      return (at: Vec3): [number, number] | null => {
        const v = sub(at, e);
        const z = dot(v, fwd);
        if (z <= 0) return null;
        // Hidden if the line from the eye meets the planet first.
        const a = dot(v, v);
        const b = 2 * dot(e, v);
        const disc = b * b - 4 * a * clear;
        if (disc > 0) {
          const hit = (-b - Math.sqrt(disc)) / (2 * a);
          if (hit > 0 && hit < 0.9995) return null;
        }
        return [0.5 + 0.5 * dot(v, right) / (z * tanH), 0.5 - 0.5 * dot(v, up) / (z * tanV)];
      };
    };
    // In the frame means clear of the heading above and the closing
    // figure below; and for the balloon, clear by the length of what
    // hangs under it.
    const framed = (xy: [number, number] | null, low = 0.665) => xy !== null
      && xy[0] >= 0.09 && xy[0] <= 0.91 && xy[1] >= 0.305 && xy[1] <= low;
    const launch = scale(path.pos(0), 1 + 0.6 / EARTH_KM);
    // Everything, the launch site's mark on the ground included; and if
    // no view has all of that, everything that is drawn in the air.
    for (const withLaunch of [true, false]) {
      for (let km = drawnPeakKm * 2; km < highestKm; km *= 1.04) {
        for (const lean of [1, 0.6, 0.3, 0]) {
          const p = poseAt(centre, km, lean);
          const show = shows(p);
          if ((!withLaunch || framed(show(launch))) && framed(show(drawn.at(-1)!), 0.615)
            && drawn.every((at) => framed(show(at)))) return p;
        }
      }
    }
    // A path no one view holds. From as far off as the frame makes sense
    // of, over the middle, moved towards the balloon until it at least is
    // in sight: where the flight is now is the thing a closing view owes.
    // And clear of the closing figure if it can be, before merely in
    // sight.
    const last = drawn.at(-1)!;
    const steps = Array.from({ length: 11 }, (_, i) => i / 10);
    for (const clear of [true, false]) {
      for (const f of steps) {
        const p = poseAt(slerp(centre, end, f), highestKm, 0);
        const at = shows(p)(last);
        if (clear ? framed(at, 0.615) : at !== null) return p;
      }
    }
    return poseAt(end, highestKm, 0);
  })();

  /** The pull-back, from the chase to the closing view. What the eye
   * looks at goes the short way over the ground, and the eye keeps its
   * place by it: how far off it stands, and round to which side, each
   * going evenly from the one view's to the other's. Moving the eye
   * itself the short way instead leaves the turn to fall out of the
   * difference, and where the closing view is from nearly overhead that
   * is all of it at once, in the last few frames: the planet spinning as
   * it settles. */
  function poseAtTime(t: number): Pose {
    const chase = chasePose(t);
    const f = smooth(chaseS - COAST_S, seconds - 0.5, t);
    if (f <= 0) return chase;
    const look = slerp(chase.look, revealPose.look, f);
    const from = standOff(chase, look);
    const to = standOff(revealPose, look);
    const a = from.side ?? to.side;
    const b = to.side ?? from.side;
    const eyeKm = chase.eyeKm * Math.pow(revealPose.eyeKm / chase.eyeKm, f);
    if (!a || !b) return { eye: look, eyeKm, look };
    const turn = Math.atan2(dot(cross(a, b), look), dot(a, b)) * f;
    const side = add(scale(a, Math.cos(turn)), scale(cross(look, a), Math.sin(turn)));
    return { eye: travel(look, side, mix(from.angle, to.angle, f)), eyeKm, look };
  }

  // ---- the numbers ----
  const ending: Ending = opts.hours ? "cut" : opts.ending ?? "cut";
  const lastDay = new Date(path.endMs).toLocaleDateString("en-US", {
    month: "short", day: "numeric", timeZone: "UTC",
  }).toUpperCase();
  const days = spanMs / 86400000;
  const clockStepH = stepFor(hoursPerSecond, 2.5, [1, 2, 3, 6, 12, 24]);
  const total = u.distance(path.totalKm, units);
  const distStep = stepFor(total.value / chaseS, 5, [1, 5, 10, 25, 50, 100, 250, 500, 1000]);
  const altStep = units === "imperial" ? 500 : 100;
  const fmt = (n: number) => Math.round(n).toLocaleString("en-US");

  // ---- where it is ----
  /** What the balloon is over, frame by frame through the chase, settled
   * so that no name is up for less than a third of a second: about as
   * briefly as two words can be shown and still be caught. */
  const OVER_HZ = 30;
  const find = await places;
  const overFrames = (() => {
    const frames = Math.round(chaseS * OVER_HZ) + 1;
    const named = [];
    for (let f = 0; f < frames; f++) {
      const [lon, lat] = lonLat(path.at(flightMs(f / OVER_HZ)).pos);
      named.push(find(lon, lat));
    }
    return overLine(named, Math.round(OVER_HZ / 3));
  })();

  /** A number on screen is read at a held instant, a few times a second,
   * so it steps at a pace an eye can follow instead of blurring. */
  const held = (t: number, hz: number) => path.at(flightMs(Math.floor(t * hz) / hz));

  /** The lettering's state at a second of film. */
  function setHud(t: number): void {
    const done = t >= chaseS;
    const ms = flightMs(Math.floor(t * 4) / 4);
    const hours = (ms - path.startMs) / 3600000;
    const h = done ? spanMs / 3600000 : Math.floor(hours / clockStepH) * clockStepH;
    const d = Math.floor(h / 24);
    const a = held(t, 4);
    // A flight gone silent ends on that and the day, not on its last
    // report as if it were still coming in: its last height and speed
    // go grey with the lamp.
    const over = done && ending === "silent";
    const quiet = !a.heard || over;
    const sp = held(t, 3);
    const dist = u.distance(held(t, 6).distanceKm, units).value;
    const labels = u.unitLabels(units);
    hud.stats = [
      days > 3
        ? { label: "ELAPSED", value: `${d}`, quiet: false,
          unit: clockStepH >= 24 || done ? "d" : `d ${Math.floor(h - d * 24)}h` }
        : { label: "ELAPSED", value: `${Math.floor(h)}`, unit: "h", quiet: false },
      { label: "ALTITUDE", unit: labels.altitude, quiet,
        value: fmt(Math.round(u.altitude(a.altitudeM, units).value / altStep) * altStep) },
      { label: "SPEED", unit: labels.speed, quiet,
        value: fmt(Math.round(u.speed(sp.speedKt, units).value / 5) * 5) },
      { label: "DISTANCE", unit: labels.distance, quiet: false,
        value: fmt(done ? total.value : Math.floor(dist / distStep) * distStep) },
    ];

    const sunlit = dot(a.pos, sunVector(ms)) > -0.05;
    hud.status = over ? `LAST HEARD ${lastDay}`
      : a.heard ? "TRANSMITTING" : sunlit ? "NO SIGNAL" : "ASLEEP · NO SUN";
    hud.heard = !over && a.heard;

    // Each name comes up over a fifth of a second; the line leaves as the
    // camera does, when the planet itself says where the balloon is.
    const at = overFrames[Math.min(overFrames.length - 1, Math.floor(t * OVER_HZ))];
    hud.over = at ? {
      name: at.name,
      detail: at.detail,
      // On the side the trail is not.
      side: side > 0 ? "right" : "left",
      show: smooth(0, 0.2, at.since / OVER_HZ) * (1 - smooth(chaseS - COAST_S, chaseS, t)),
    } : null;
    hud.end.show = smooth(chaseS + 0.5, chaseS + 1.5, t);
  }
  {
    // Cut short, not rounded, as the clock above it is: a flight of 10.96
    // days is not to read "10 d" and "in 11 days" on the one frame.
    const long = days >= 2 ? `${Math.floor(days * 10) / 10} days`
      : `${Math.floor(spanMs / 3600000)} hours`;
    hud.end.figure = fmt(total.value);
    hud.end.unit = total.unit === "mi" ? "miles" : "km";
    // The furthest it has got, as the dashboard's records count it
    // (pico/records.ts): round the world, or half way, or over the ocean.
    const summary = opts.hours ? null : summarize(meta, opts.track, opts.ghosts, opts.spoofed as TrackPoint[] ?? []);
    const feats: [CrossingKey, string][] = [
      ["around", "round the world in"], ["half", "halfway round the world in"],
      ["atlantic", "across the Atlantic in"],
    ];
    const feat = feats.find(([key]) => summary?.values[key] != null);
    // And where that leaves it, for the whole of a flight: exactly, since
    // this line is held and has no need of settling.
    const [lon, lat] = lonLat(path.pos(path.count - 1));
    const end = find(lon, lat);
    const where = [end.feature, end.country].filter(Boolean).join(", ") || end.wide;
    hud.end.lines = [
      { tone: "plain", text: (ending === "cut" ? `in its first ${long}` : `in ${long}`)
        + (ending === "flying" ? " · still flying" : "") },
      { tone: "gold", text: feat && summary
        ? `${feat[1]} ${RECORDS.find((r) => r.key === feat[0])!.fmt(summary.values[feat[0]]!, units, summary)}`
        : "" },
      // Where it is, or was last: not for a film that stops before the
      // flight does, whose last frame is neither.
      { tone: "accent", text: ending === "cut" || !where ? ""
        : `${ending === "flying" ? "now over" : "last heard over"} ${where}` },
    ];
  }

  // ---- the balloon and its trail ----
  /** Which steps of the path fall inside a silence. */
  const quietAt = new Uint8Array(path.count);
  for (let i = 0; i < path.count; i++) {
    quietAt[i] = path.at(path.startMs + spanMs * i / (path.count - 1)).heard ? 0 : 1;
  }
  /** A post for each report heard, thinned on a long flight to what the
   * frame can hold. */
  const posts: number[] = [];
  {
    const minGap = spanMs / chaseS / 14;
    let lastMs = -Infinity;
    for (const p of opts.track) {
      const ms = parseUtc(p.utc).getTime();
      if (ms < path.startMs || ms > path.endMs || ms - lastMs < minGap) continue;
      posts.push(path.index(ms));
      lastMs = ms;
    }
  }
  /** The launch site's name, for a flight that comes with one: the place
   * after the time in its tracker's "Launched" line, as the dashboard's
   * flights have it and the example here does. */
  const launchedAt = /·\s*([^·(]+?)\s*(\(|$)/.exec(meta.tracker?.Launched ?? "")?.[1];
  const launchName = (launchedAt ? `Launch · ${launchedAt}` : "Launch").toUpperCase();

  type Clip = [number, number, number, number];
  function draw(): void {
    if (!camera) return;
    const { matrix: m, eye } = camera;
    const t = now;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const clip = (p: Vec3, km: number): Clip => {
      const g = toGlobe(p);
      const k = 1 + km / EARTH_KM;
      const x = g[0] * k;
      const y = g[1] * k;
      const z = g[2] * k;
      return [
        m[0]! * x + m[4]! * y + m[8]! * z + m[12]!,
        m[1]! * x + m[5]! * y + m[9]! * z + m[13]!,
        m[2]! * x + m[6]! * y + m[10]! * z + m[14]!,
        m[3]! * x + m[7]! * y + m[11]! * z + m[15]!,
      ];
    };
    /** True when the planet is between the eye and a point. */
    const hidden = (p: Vec3, km: number): boolean => {
      const g = toGlobe(p);
      const k = 1 + Math.max(km, 0.6) / EARTH_KM;
      const d: Vec3 = [g[0] * k - eye[0], g[1] * k - eye[1], g[2] * k - eye[2]];
      const a = dot(d, d);
      const b = 2 * dot(eye, d);
      const c = dot(eye, eye) - 1;
      const disc = b * b - 4 * a * c;
      if (disc <= 0) return false;
      const s = (-b - Math.sqrt(disc)) / (2 * a);
      return s > 0 && s < 0.9995;
    };
    const NEAR = 1e-5;
    const px = (c: Clip): [number, number] =>
      [(c[0] / c[3] * 0.5 + 0.5) * W, (0.5 - c[1] / c[3] * 0.5) * H];
    /** How far past the frame's edges a line is still drawn, in half
     * frames. A line that goes on behind the lens is cut here, and has to
     * be: cut only at the lens it ends hundreds of billions of pixels
     * off, and a canvas given a path that size goes wrong elsewhere in
     * the frame. Chrome stopped clipping the balloon's film to its
     * outline, which showed as a white square round it, wherever a
     * flight came back past its own line. */
    const GUARD = 6;
    /** How far inside each side of that a point is: in front of the lens,
     * then right, left, top and bottom. Negative is outside. */
    const inside = (c: Clip, side: number): number =>
      side === 0 ? c[3] - NEAR
        : side === 1 ? GUARD * c[3] - c[0]
        : side === 2 ? GUARD * c[3] + c[0]
        : side === 3 ? GUARD * c[3] - c[1]
        : GUARD * c[3] + c[1];
    const SIDES = 5;
    const between = (a: Clip, b: Clip, f: number): Clip =>
      [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f, a[3] + (b[3] - a[3]) * f];
    /** True when a point can be drawn at: in front of the lens and no
     * further out of the frame than a line is followed. */
    const inFrame = (c: Clip): boolean => {
      for (let k = 0; k < SIDES; k++) if (inside(c, k) < 0) return false;
      return true;
    };
    /** The part of a segment that is to be drawn, or null if none is. An
     * end that needed no cutting comes back as itself. */
    const cut = (a: Clip, b: Clip): [Clip, Clip] | null => {
      let f0 = 0;
      let f1 = 1;
      for (let k = 0; k < SIDES; k++) {
        const da = inside(a, k);
        const db = inside(b, k);
        if (da < 0 && db < 0) return null;
        if (da < 0) f0 = Math.max(f0, da / (da - db));
        else if (db < 0) f1 = Math.min(f1, da / (da - db));
      }
      if (f0 > f1) return null;
      return [f0 > 0 ? between(a, b, f0) : a, f1 < 1 ? between(a, b, f1) : b];
    };
    /** Add a segment to the current path, as much of it as is drawn. */
    const segment = (a: Clip, b: Clip) => {
      const part = cut(a, b);
      if (!part) return;
      const [x0, y0] = px(part[0]);
      const [x1, y1] = px(part[1]);
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
    };
    /** Add a line through points to the current path, as far as `ok`
     * allows, each run of it one connected stroke so that dashes run
     * along it. */
    const strand = (pts: Clip[], ok: (i: number) => boolean) => {
      let open = false;
      for (let i = 0; i + 1 < pts.length; i++) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        const part = ok(i) ? cut(a, b) : null;
        if (!part) { open = false; continue; }
        const [p, r] = part;
        if (!open || p !== a) {
          const [x0, y0] = px(p);
          ctx.moveTo(x0, y0);
        }
        const [x1, y1] = px(r);
        ctx.lineTo(x1, y1);
        open = r === b;
      }
    };
    /** Add a polygon to the current path, cut the same way, for a fill.
     * Left open: a fill closes every outline itself, and closePath in a
     * path of thousands of them, as the wall is, costs more the longer
     * the path already is (in Chrome, most of a frame). */
    const polygon = (pts: Clip[]) => {
      let out = pts;
      for (let k = 0; k < SIDES && out.length >= 3; k++) {
        let whole = true;
        for (const c of out) if (inside(c, k) < 0) { whole = false; break; }
        if (whole) continue;
        const next: Clip[] = [];
        for (let i = 0; i < out.length; i++) {
          const a = out[i]!;
          const b = out[(i + 1) % out.length]!;
          const da = inside(a, k);
          const db = inside(b, k);
          if (da >= 0) next.push(a);
          if ((da >= 0) !== (db >= 0)) next.push(between(a, b, da / (da - db)));
        }
        out = next;
      }
      if (out.length < 3) return;
      const [x0, y0] = px(out[0]!);
      ctx.moveTo(x0, y0);
      for (let i = 1; i < out.length; i++) {
        const [x, y] = px(out[i]!);
        ctx.lineTo(x, y);
      }
    };

    const ms = flightMs(t);
    const s = path.at(ms);
    const upTo = path.index(ms);
    const drawnKm = s.altitudeM / 1000 * tall;
    const sun = sunVector(ms);
    const light = smooth(-0.12, 0.16, dot(s.pos, sun));
    const reveal = smooth(chaseS - COAST_S, seconds - 0.5, t);
    const line = W / 540;

    // The path so far, in the air and on the ground, with now on the end.
    const n = Math.floor(upTo) + 1;
    const air: Clip[] = [];
    const ground: Clip[] = [];
    const seen: boolean[] = [];
    for (let i = 0; i < n; i++) {
      const p = path.pos(i);
      const km = path.alt(i) / 1000 * tall;
      air.push(clip(p, km));
      ground.push(clip(p, 0));
      seen.push(!hidden(p, km));
    }
    air.push(clip(s.pos, drawnKm));
    ground.push(clip(s.pos, 0));
    seen.push(true);
    const quiet = (i: number) => quietAt[Math.min(i, path.count - 1)] === 1;

    // The wall between them.
    for (const pass of [false, true]) {
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        if (!seen[i] || !seen[i + 1] || quiet(i) !== pass) continue;
        polygon([air[i]!, air[i + 1]!, ground[i + 1]!, ground[i]!]);
      }
      ctx.fillStyle = pass ? "rgba(125, 211, 252, 0.05)" : "rgba(125, 211, 252, 0.13)";
      ctx.fill();
    }
    // Its foot on the ground.
    ctx.beginPath();
    strand(ground, (i) => seen[i]! && seen[i + 1]!);
    ctx.strokeStyle = "rgba(4, 10, 24, 0.5)";
    ctx.lineWidth = 2.2 * line;
    ctx.lineCap = "round";
    ctx.stroke();
    // A post for each report heard.
    ctx.beginPath();
    for (const at of posts) {
      if (at > upTo) break;
      const i = Math.round(at);
      if (seen[i]) segment(air[i]!, ground[i]!);
    }
    ctx.strokeStyle = "rgba(186, 230, 253, 0.34)";
    ctx.lineWidth = 0.9 * line;
    ctx.stroke();
    // The line itself: solid where it was heard, dashed across a silence.
    for (const pass of [true, false]) {
      ctx.save();
      ctx.beginPath();
      strand(air, (i) => seen[i]! && seen[i + 1]! && quiet(i) === pass);
      ctx.lineJoin = "round";
      ctx.shadowColor = "rgba(125, 211, 252, 0.9)";
      ctx.shadowBlur = (pass ? 4 : 10) * line * dpr;
      ctx.strokeStyle = pass ? "rgba(186, 230, 253, 0.7)" : "rgba(224, 244, 255, 0.98)";
      ctx.lineWidth = (pass ? 1.7 : 2.6) * line;
      if (pass) ctx.setLineDash([5 * line, 6 * line]);
      ctx.stroke();
      ctx.restore();
    }

    // Where it left from: marked and named whenever it is in the frame,
    // which is at the start, in the closing view, and for a flight that
    // has been right round the world, when it comes back over the horizon.
    const start = path.pos(0);
    if (!hidden(start, 0)) {
      const c = clip(start, 0);
      if (inFrame(c)) {
        const [x, y] = px(c);
        ctx.save();
        ctx.beginPath();
        ctx.arc(x, y, 4.5 * line, 0, Math.PI * 2);
        ctx.fillStyle = "#fbbf24";
        ctx.shadowColor = "rgba(251, 191, 36, 0.9)";
        ctx.shadowBlur = 10 * line * dpr;
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.beginPath();
        ctx.arc(x, y, 9 * line, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(251, 191, 36, 0.75)";
        ctx.lineWidth = 1.2 * line;
        ctx.stroke();
        // Its name goes on the side away from the balloon; with the
        // balloon right over it, the side the "over" line is not on.
        const balloon = clip(s.pos, drawnKm);
        const apart = balloon[3] > NEAR ? x - px(balloon)[0] : 0;
        const dir = Math.abs(apart) > 30 * line ? Math.sign(apart) : side > 0 ? -1 : 1;
        ctx.font = `600 ${11 * line}px ui-monospace, "SF Mono", Menlo, monospace`;
        ctx.textAlign = dir > 0 ? "left" : "right";
        ctx.shadowColor = "rgba(3, 6, 13, 0.95)";
        ctx.shadowBlur = 5 * line * dpr;
        ctx.fillStyle = "#fde68a";
        // Not across the heading, when the pull-back carries it up there:
        // the ring is enough.
        // Nor off the edge of the frame: where the place will not fit,
        // the one word does.
        const end = x + dir * (15 * line + ctx.measureText(launchName).width);
        const name = end > 0.03 * W && end < 0.97 * W ? launchName : "LAUNCH";
        if (y > 0.3 * H) ctx.fillText(name, x + dir * 15 * line, y + 4 * line);
        ctx.restore();
      }
    }

    // The balloon, the ground under it, and the line between: its height.
    if (hidden(s.pos, drawnKm)) return;
    const top = clip(s.pos, drawnKm);
    const foot = clip(s.pos, 0);
    if (top[3] < NEAR) return;
    const [bx, by] = px(top);
    const radius = mix(0.052, 0.036, reveal) * W;
    if (foot[3] > NEAR && !hidden(s.pos, 0)) {
      const [fx, fy] = px(foot);
      // Its shadow: a patch of ground, in perspective.
      const east = norm(cross([0, 0, 1], s.pos));
      const north = cross(s.pos, east);
      const size = 0.05 * drawnPeakKm / EARTH_KM * mix(1, 3, reveal);
      ctx.save();
      ctx.filter = `blur(${2.5 * line * dpr}px)`;
      ctx.beginPath();
      const ring: Clip[] = [];
      for (let k = 0; k < 20; k++) {
        const ang = k / 20 * Math.PI * 2;
        ring.push(clip(travel(s.pos, add(scale(east, Math.cos(ang)), scale(north, Math.sin(ang))), size), 0));
      }
      polygon(ring);
      ctx.fillStyle = `rgba(2, 6, 16, ${mix(0.35, 0.62, light)})`;
      ctx.fill();
      ctx.restore();
      // The drop line, from the ground up to the end of the wire.
      const dx = bx - fx;
      const dy = by - fy;
      const length = Math.hypot(dx, dy);
      const clear = WIRE_END * radius;
      if (length > clear + 4) {
        const f = (length - clear) / length;
        ctx.beginPath();
        ctx.moveTo(fx, fy);
        ctx.lineTo(fx + dx * f, fy + dy * f);
        ctx.strokeStyle = "rgba(255, 255, 255, 0.62)";
        ctx.lineWidth = 1.1 * line;
        ctx.setLineDash([3 * line, 4 * line]);
        ctx.stroke();
        ctx.setLineDash([]);
        // A tick every so much real height: the scale the drawn height
        // is read against.
        const stepM = units === "imperial" ? 10000 / u.M_TO_FT : 2500;
        ctx.beginPath();
        for (let hM = stepM; hM < s.altitudeM; hM += stepM) {
          const c = clip(s.pos, hM / 1000 * tall);
          if (c[3] < NEAR) continue;
          const [tx, ty] = px(c);
          if (Math.hypot(tx - bx, ty - by) < clear + 3) continue;
          ctx.moveTo(tx - 5 * line, ty);
          ctx.lineTo(tx + 5 * line, ty);
        }
        ctx.strokeStyle = "rgba(255, 255, 255, 0.75)";
        ctx.lineWidth = 1.2 * line;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(fx, fy, 2.4 * line, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
      ctx.fill();
    }
    drawBalloon(ctx, bx, by, {
      radius,
      fill: fillAt(s.altitudeM, floatM, groundM),
      light,
      sway: Math.sin(t * 1.7) * 0.035,
    });
  }

  // ---- frames ----
  let closing = false;
  function frame(t: number): void {
    now = Math.min(seconds, Math.max(0, t));
    const pose = poseAtTime(now);
    if ((now > chaseS - COAST_S) !== closing) {
      closing = !closing;
      map.setLayoutProperty("closing", "visibility", closing ? "visible" : "none");
    }
    map.jumpTo(aim(pose, H));
    setHud(now);
    map.triggerRepaint();
  }

  // ---- the tiles of frames to come ----
  let ahead: Ahead | null = null;
  let aheadStep = 0;
  /** The first second of film whose tiles have not been asked for. */
  let aheadFrom = -1;
  const RASTERS = ["far", "marble", "closing", "basemap"] as const;
  /** The tiles the view at a second of film is drawn from. Turns the map
   * to it to ask, so the frame to be drawn has to be set after. */
  function tilesAt(t: number): string[] {
    const view = aim(poseAtTime(t), H);
    map.jumpTo(view);
    const urls: string[] = [];
    for (const id of RASTERS) {
      if (id === "closing" && t <= chaseS - COAST_S) continue;
      if (id === "basemap" && view.zoom < DETAIL_FROM_ZOOM) continue;
      const { tiles, tileSize: size, maxzoom } = map.getSource<RasterTileSource>(id)!;
      for (const { canonical: c } of map.coveringTiles({ tileSize: size, minzoom: 0, maxzoom, roundZoom: true })) {
        urls.push(tiles[0]!.replace("{z}", String(c.z)).replace("{x}", String(c.x)).replace("{y}", String(c.y)));
      }
    }
    return urls;
  }
  function lookAhead(t: number): void {
    if (!ahead) return;
    // On from the frame sought, whatever was asked for before a jump.
    if (aheadFrom < t || aheadFrom > t + AHEAD_S + 2 * aheadStep) aheadFrom = t;
    const until = Math.min(seconds, t + AHEAD_S);
    for (; aheadFrom <= until; aheadFrom += aheadStep) ahead.want(tilesAt(aheadFrom));
  }

  let raf = 0;
  const onResize = () => { resize(); map.resize(); frame(now); };
  const reel: Reel = {
    seconds,
    get lights() { return lightsOn; },
    lit,
    get width() { return canvas.width; },
    get height() { return canvas.height; },
    get time() { return now; },
    setPixelRatio(r) {
      if (r === dpr) return;
      ratio = r;
      resize();
      map.setPixelRatio(r);
      frame(now);
      // Both canvases were emptied by the change of size: drawn again
      // here and now, not at the browser's next frame, which would show
      // one frame of nothing first.
      map.redraw();
    },
    capture(into) {
      into.drawImage(map.getCanvas(), 0, 0, canvas.width, canvas.height);
      into.drawImage(canvas, 0, 0);
    },
    fetchAhead(step) {
      const mine = openAhead();
      ahead?.close();
      ahead = mine;
      aheadStep = step;
      aheadFrom = -1;
      map.setTransformRequest((url, type) => ({ url: type === "Tile" ? mine.through(url) : url }));
      return () => {
        if (ahead !== mine) return;
        ahead = null;
        map.setTransformRequest(null);
        mine.close();
      };
    },
    seek(t) {
      lookAhead(t);
      frame(t);
      // Drawn here and now, not at the browser's next frame: when every
      // tile the view needs is already in hand, which is most frames of a
      // film whose tiles the browser has kept, that is the frame done.
      map.redraw();
      if (map.loaded() && map.areTilesLoaded()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const timer = setTimeout(done, 15000);
        // Drawn again here as soon as the last tile it waits for is in, and
        // that is the frame done. MapLibre would say it is idle, but only
        // once it has drawn at the browser's next frame, which is a frame
        // of the screen lost at every frame of the film, and in a tab out
        // of sight never comes.
        const beat = new MessageChannel();
        let asked = false;
        const ask = () => {
          if (asked) return;
          asked = true;
          beat.port2.postMessage(0);
        };
        const look = () => { if (map.areTilesLoaded()) ask(); };
        beat.port1.onmessage = () => {
          asked = false;
          map.redraw();
          if (map.loaded() && map.areTilesLoaded()) done();
        };
        // And now and then regardless: a tile can settle in some way that
        // says nothing. (Out of sight, a timer runs once a second at most.)
        const backstop = setInterval(ask, 250);
        function done() {
          clearTimeout(timer);
          clearInterval(backstop);
          for (const type of SETTLING) map.off(type, look);
          beat.port1.close();
          resolve();
        }
        for (const type of SETTLING) map.on(type, look);
        look();
      });
    },
    play(from = 0) {
      cancelAnimationFrame(raf);
      const t0 = performance.now() - from * 1000;
      let drawnAt = -Infinity;
      // By the time the browser gives for the frame it is about to show,
      // not the time this happens to run at: the screen's own beat, so
      // the film moves evenly and the count below is exact.
      const tick = (ms: number) => {
        // A screen that refreshes 120 times a second or more is drawn for
        // at every other: twice the work for nothing a film made at 30
        // frames a second can show. At 60, 75 or 90, every one.
        if (ms - drawnAt >= 9.5) {
          const t = Math.min(seconds, (Math.max(0, ms - t0) / 1000) % (seconds + 1.5));
          // Held on the closing card, the frame is the one already up.
          if (t !== seconds || now !== seconds) {
            drawnAt = ms;
            frame(t);
            if (t === seconds) opts.onEnd?.();
          }
        }
        // Asked for after `frame`, and it has to be: MapLibre draws at
        // the browser's next frame, and takes no second request while one
        // is waiting. Asked for first, this would run ahead of that
        // drawing every time, its request would be the one not taken, and
        // the film would be drawn at every other frame of the screen's.
        raf = requestAnimationFrame(tick);
      };
      tick(performance.now());
    },
    stop() { cancelAnimationFrame(raf); },
    destroy() {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", onResize);
      map.remove();
      style.remove();
      container.classList.remove("reel");
      container.innerHTML = "";
    },
  };
  window.addEventListener("resize", onResize);
  ready = true;
  frame(0);
  for (const id of ["far", "marble", "basemap"]) map.setLayoutProperty(id, "visibility", "visible");
  await reel.seek(0);
  if (opts.awaitLights === false) askForLights();
  return reel;
}
