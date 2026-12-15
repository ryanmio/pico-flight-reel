# Send a film as a link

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
