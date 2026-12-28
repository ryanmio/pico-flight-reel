/** The map's tiles, fetched before the film needs them.
 *
 * A film being saved is taken a frame at a time, each frame whole. Left to
 * itself MapLibre asks for a tile when it first draws a view with that
 * tile in it, so nearly every frame of a moving film stops for a trip to
 * the tile servers and back. But where the camera goes is known from the
 * first frame to the last (scene.ts). So while a film is saved the tiles
 * of the next seconds of it are asked for here, a good many at a time, and
 * MapLibre is handed them from here when it comes to want them.
 *
 * Nothing is asked for that the film would not ask for itself, and a tile
 * that could not be had early is asked for again when its frame comes.
 */
import { addProtocol, removeProtocol } from "maplibre-gl";

/** Requests out at once, as in scene.ts. One the film is waiting for goes
 * out whatever else is. */
const AT_ONCE = 48;
/** Bytes of tiles kept once in, as they came: the oldest go first. A few
 * seconds of film are well inside it. */
const KEEP_BYTES = 32e6;
/** Pauses before asking again when a server that was answering cannot be
 * reached, in milliseconds. Together less than `seek` waits for a frame,
 * and enough for a phone to find its network again. */
const AGAIN_MS = [500, 1000, 2000, 4000, 4000];

export interface Ahead {
  /** Have these in hand soon, in this order. */
  want(urls: string[]): void;
  /** The address MapLibre is to use for a tile to be handed it from here. */
  through(url: string): string;
  /** Stop asking, and let go of all of it. */
  close(): void;
}

let opened = 0;

export function openAhead(): Ahead {
  const scheme = `ahead${++opened}`;
  const over = new AbortController();
  const held = new Map<string, Promise<ArrayBuffer>>();
  const sizes = new Map<string, number>();
  const waiting = new Set<string>();
  /** The servers that have answered, and are worth waiting for. */
  const answering = new Set<string>();
  let out = 0;
  let bytes = 0;

  const pause = (ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      over.signal.removeEventListener("abort", finish);
      resolve();
    }
    over.signal.addEventListener("abort", finish);
  });

  async function load(url: string): Promise<ArrayBuffer> {
    const { host } = new URL(url);
    for (let tries = 0; ; tries++) {
      try {
        const res = await fetch(url, { headers: { accept: "image/webp,*/*" }, signal: over.signal });
        // MapLibre goes by the status: for a tile that is not there it
        // draws the one above.
        if (!res.ok) throw Object.assign(new Error(`tile: ${res.status}`), { status: res.status });
        const data = await res.arrayBuffer();
        answering.add(host);
        return data;
      } catch (err) {
        const refused = (err as { status?: number }).status !== undefined;
        if (refused || over.signal.aborted || !answering.has(host)) throw err;
        if (tries === AGAIN_MS.length) {
          // Gone, not blinking: the film goes on without it, and does not
          // stop like this at every tile from now on.
          answering.delete(host);
          throw err;
        }
        await pause(AGAIN_MS[tries]!);
      }
    }
  }

  function start(url: string): Promise<ArrayBuffer> {
    waiting.delete(url);
    out++;
    const tile = load(url);
    held.set(url, tile);
    tile.then((data) => {
      sizes.set(url, data.byteLength);
      bytes += data.byteLength;
      for (const [old, size] of sizes) {
        if (bytes <= KEEP_BYTES) break;
        bytes -= size;
        sizes.delete(old);
        held.delete(old);
      }
    }, () => { held.delete(url); }).finally(() => { out--; next(); });
    return tile;
  }
  function next(): void {
    for (const url of waiting) {
      if (out >= AT_ONCE || over.signal.aborted) return;
      void start(url);
    }
  }

  addProtocol(scheme, (request, abort) => new Promise((resolve, reject) => {
    const url = request.url.slice(scheme.length + 3);
    abort.signal.addEventListener("abort", () => reject(abort.signal.reason));
    (held.get(url) ?? start(url)).then((data) => resolve({ data }), reject);
  }));

  return {
    want(urls) {
      for (const url of urls) if (!held.has(url)) waiting.add(url);
      next();
    },
    through: (url) => `${scheme}://${url}`,
    close() {
      over.abort();
      waiting.clear();
      held.clear();
      sizes.clear();
      removeProtocol(scheme);
    },
  };
}
