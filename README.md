# Pico Flight Reel

[![Four pico balloon flights played back side by side, each ending on the whole path around the globe](docs/media/hero.webp)](https://flight-reel.vercel.app/)

A pico balloon is a party-size balloon carrying a solar-powered radio
tracker that weighs a few grams. It floats at about 40,000 feet, can stay
up for weeks or months, and often goes right round the world, heard along
the way by volunteer radio receivers.

Flight Reel turns one of those flights into a short vertical film, in your
browser: the path flown from just behind the balloon, launch to now, over
NASA's imagery of the Earth by day and by night, saved as a 1080 × 1920
MP4. Nothing is uploaded and there is no server.

**[Make a reel of your flight →](https://flight-reel.vercel.app/)**

Give it a callsign, a U4B channel and a launch day, or paste a WSPR TV or
Traquito link. It reads the flight from [wspr.live](https://wspr.live/).
For trackers that send standard U4B telemetry (Traquito and the like) on
30, 20, 17, 15, 12 or 10 m.

## Flights to watch

The four above, as films. Each link reads the flight and plays it.

| Flight | Launched | |
|---|---|---|
| [**ZS1ERZ**](https://flight-reel.vercel.app/?cs=ZS1ERZ&ch=24&from=2025-12-16&band=10m) | December 16, 2025 | 85,183 miles in 58 days, round and round Antarctica |
| [**KJ6MEL**](https://flight-reel.vercel.app/?cs=KJ6MEL&ch=503&from=2026-10-18) | October 18, 2026 | 60,061 miles in 45 days, across the equator and last heard over Angola |
| [**KC9WTM**](https://flight-reel.vercel.app/?cs=KC9WTM&ch=484&from=2026-11-15) | November 15, 2026 | Round the world in about 10 days |
| [**KR4OGH PT02**](https://flight-reel.vercel.app/?cs=KR4OGH&ch=178&from=2026-11-11&name=PT02) | November 11, 2026 | Round the world in about 12 days |

## More

- [What is in a reel](docs/reading-a-reel.md): what each thing on screen means.
- [Send a film as a link](docs/links.md): the address that names a flight.
- [Running and changing it](docs/development.md): run, render from the
  terminal, deploy, and how the code is put together.

It grew out of the [KR4OGH pico balloon dashboard](https://github.com/ryanmio/kr4ogh-pico),
whose decoder it uses.

## Credits and licence

MIT; see [LICENSE](LICENSE). Spots are wspr.live's. Imagery is NASA's Blue
Marble and Black Marble, and Esri's World Imagery close to the ground.
Place names and outlines are from Natural Earth, which is in the public
domain.
