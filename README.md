# Pico Flight Reel

A pico balloon's flight as a short vertical film, made in your browser.

Give it a callsign, a U4B channel and a launch day (or paste a WSPR TV or
Traquito link). It reads the flight from [wspr.live](https://wspr.live/),
plays it back from just behind the balloon, launch to now, and saves it as
a 1080 × 1920 MP4. Nothing is uploaded and there is no server: the flight
is read and the video is encoded on the visitor's own device.

For trackers that send standard U4B telemetry (Traquito and the like) on
30, 20, 17, 15, 12 or 10 m. No band need be chosen: a flight is looked for on
20 m, and on the others if it is not there. One that flies the same
callsign and channel on two bands can be told apart under "More options",
and a pasted tracker link that names its band is taken at its word.

It grew out of the [KR4OGH pico balloon dashboard](https://github.com/ryanmio/kr4ogh-pico),
whose decoder it uses.

## What is in a reel

Everything on screen is the flight's own data.

- **The path** is flown at one steady clock, so the balloon crosses the
  screen at the speed it flew. It is dashed where the tracker was silent,
  and each thin post under it is a report that was heard.
- **The light** is where the sun was: day, dusk, night with the towns lit,
  dawn. A solar tracker's silences are the dark stretches.
- **Height is drawn far taller than life.** To scale, 12 km over a path of
  thousands is flat on the ground. The drop line's ticks are real height
  and the numbers are the real ones.
- **The name beside the balloon** is what it is over: a country, a sea or
  an ocean, with the feature being crossed under it. No name is up for
  less than a third of a second.
- **The gold ring** is the launch site. The closing view pulls back to hold
  the whole path, both ends of it in sight: for a flight that ends half a
  world from where it began, or has been right round, that is the planet
  from over the pole with the path a ring around it.
- **The closing words** say only what is known. A balloon heard within
  the day is "still flying" and "now over" a place. One looked for and
  not heard for a day or more is "last heard", with the day and the
  place, and its last height and speed go grey; never "ended", since a
  balloon out of every receiver's earshot is silent too. A film that
  stops before the flight does (a flight longer than is read, a tracker
  link with an end date, the example once it is a day old) is of "its
  first 12 days", and says nothing of where the balloon is now.
- **The camera** follows the balloon's heading no faster than 45 degrees a
  second, so a balloon that doubles back in a wind change is a slow swing
  round it and not the planet spinning.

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

## Send a film as a link

An address can name the flight, so a film can be sent to someone as a
link instead of a file: `/?cs=N0CALL&ch=123&from=2026-01-31&name=Flight+3`.
"Copy link", beside "Save as a video", copies it, with the length and
units if they were chosen (`&s=30&u=km`), and with the band if the flight
was not on 20 m (`&band=10m`), so the link opens straight on it.

Whoever opens it gets the film first, playing, with whose flight it is
under it and the form put away behind "Make a reel of your flight". Their
browser reads the flight from wspr.live there and then, so nothing is
stored anywhere, a long flight takes a while to start, and a balloon
still flying is shown as far as it has got that day. A link with an end
date (`&to=2026-02-14`) is the same film every time.

On Vercel the link has a card of its own where it is pasted, with the
flight in its title (`middleware.ts`); the picture is the site's.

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

## Credits and licence

MIT; see [LICENSE](LICENSE). Spots are wspr.live's. Imagery is NASA's Blue
Marble and Black Marble, and Esri's World Imagery close to the ground.
Place names and outlines are from Natural Earth, which is in the public
domain.
