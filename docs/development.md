# Running and changing it

## Run it

```sh
npm install
npm run dev        # http://localhost:5173
npm run build      # static site in dist/
npm run check      # types
npm run camera-check   # the camera's turn limit, on a real flight
npm run channel-check  # each band's channels, against Traquito's arithmetic
```

A reel from the terminal, made by the page itself in a headless Chrome
(needs the system Chrome):

```sh
npm run render -- KR4OGH 178 2026-11-11 PT02 --seconds 30 --units mi
```

It lands in `renders/`, which git ignores.

## Deploy

It is a static Vite site: import the repository into Vercel (or anywhere
that serves `dist/`) with no settings. Vercel names the host for the share
card; elsewhere set `SITE_URL=https://your.host` for the build.

The one thing that is not a static file is `middleware.ts`, which Vercel
runs before the page is served, to give a flight's link its own card.
Anywhere else it does nothing and every link shows the site's card; the
links themselves work the same. `npm run card-check`, part of the build,
fails if the page's tags stop matching what it rewrites.

## How it is put together

- `src/reel/` — the film. `scene.ts` is the scene on a MapLibre globe,
  with `seek`, `play` and `capture`; `sky.ts` the light; `hud.ts` the
  lettering, painted on the canvas so a frame is one picture;
  `flightpath.ts` the flight as a function of time; `places.ts` the names;
  `ahead.ts` the map's tiles, fetched ahead of a film being saved;
  `fetch.ts` any flight from wspr.live; `card.ts` what a link to a flight says of itself; `ending.ts` what a film may say of
  the balloon now; `export.ts` the MP4, through the
  browser's own encoder (WebCodecs); `studio.ts` the page.
- `src/pico/` — the dashboard's decoder and track code, copied as they are
  from one commit of it (`SOURCE.json`). Not edited here: a change is made
  in the dashboard and brought over with `npm run sync:pico -- <commit>`.
- `src/data/example.json` — the flight the page opens on, already playing,
  so that opening the page asks nothing of wspr.live. Refresh it, or
  change the flight, with `npm run gen:example`.
- `src/data/places.json` — countries, seas and the big features of the
  land, cut from Natural Earth by `npm run gen:places`.
- `public/night-lights.jpg` — the Earth at night, from NASA's Black Marble,
  by `npm run gen:lights`.

wspr.live is a free service run by one person, with a limit of twenty
requests a minute. A flight is fetched four days at a time, one window
after another and paced, and kept in the browser so that coming back asks
only for what is new. A fetch stops at 120 days.
