# EyesInOrbit

A mission control for spaceflight that runs in the browser. It pulls public feeds (satellite orbits, upcoming launches, the Deep Space Network, the ISS, planet and probe ephemerides, Mars rover positions from NASA, space news), keeps them in your browser, and shows everything in an interactive 3D scene of the solar system, drawn to true scale.

<img width="2255" height="1275" alt="image" src="https://github.com/user-attachments/assets/1d3312c5-b37e-4569-99ee-27c462c0ca5e" />

## What you can do

- **Explore the sky**: thousands of satellites, stations, debris, launch pads and deep-space probes around the Earth, plus the Sun, the planets, the dwarf planets and their major moons, all at their real positions and sizes.
- **Search and filter**: type a name or ID, or use tags like `group:starlink` or `type:debris`. Hide or highlight whole groups, or browse everything as a tree grouped by the body it orbits.
- **Visit other worlds**: landers, rovers and the Ingenuity helicopter stand on the Moon, Mars and Titan at their cited coordinates (Apollo to Chang'e and Chandrayaan-3, Viking to Perseverance); Curiosity and Perseverance follow NASA's waypoint data.
- **Follow anything**: click an object to see its telemetry, launch info, livestream, news and a Wikipedia summary, and let the camera follow it.
- **Look through a telescope**: the Observatories panel lists space telescopes and ground sites. The Sky view turns the scene into a sky survey (Aladin Lite) seen from there, with the planets marked and archive images from Hubble and JWST.
- **Watch launches**: a launch board with live countdowns, livestreams in windows you can dock or float, and modeled ascent paths for Falcon 9 and Electron.
- **Control time**: live, pause, rewind, speed up to x600, or jump to any offset from now.
- **Track the ISS**: live position and solar array angles on a 3D model.
- **Pick a look**: four skins (Orbit, Classic, Terminal and a 1960s mission-control console) in Settings.
- **Arrange it your way**: every panel and stream window can be docked left, right or along the bottom, floated, folded or closed. The Layout menu has ready-made arrangements and keeps your own, and the globe moves into the part of the screen that is left.
- **Learn as you go**: no tour. A one-line hint now and then about what you are doing, each shown once; switch them off or bring them back in Settings.
- **Work offline**: data cached in the browser keeps working without a network, and `?mock=1` runs the app on synthetic data.

## Quick start

You need **Node 24**.

```
npm install
npm run dev        # Vite dev server on :5173 (the relay for the few upstreams without CORS is mounted at /relay)
```

Open <http://localhost:5173>. Run the tests with `npm test`.

## Hosting

The app is static: all upstream calls and all storage (IndexedDB) run in the visitor's browser.

- `npm run serve` builds it and serves `apps/web/dist` plus the relay with a small Node host (`PORT`, `HOST`, `WEB_DIST`, `RELAY_ALLOWED_ORIGINS`; see `.env.example`).
- Or put `apps/web/dist` on any static host and mount the relay handler (`apps/relay/src/handler.ts`) at `/relay` on the same origin. Without the relay, Horizons, Space-Track, ESA DISCOS, MAST, the NASA rover waypoints and CelesTrak do not load (CelesTrak can be called directly with `VITE_CELESTRAK_DIRECT=1`), and it is the relay that keeps the hourly cache that spares the sources.

API keys (Space-Track, Launch Library, ESA DISCOS) are entered in the app and stored unencrypted in the browser profile.

## Basic controls

| Input | Action |
|---|---|
| Left drag / wheel | Orbit / zoom |
| Right drag | Pan |
| Click | Select an object (an object with no position now shows its parent body) |
| `F` | Frame the selection |
| `S` | Toggle the surface-aligned view |
| `Esc` | Deselect and return to Earth view |
| Drag a title bar | Move a panel: drop it on a side to dock it, over the globe to float it |
| Drag the timeline (bottom) / wheel on it | Move through time / zoom the scale; click a launch flag to go to that launch |
| `Z` | Put the panels away, and bring them back |
| Layout menu (top bar) | Ready-made layouts, save your own |
| View menu (top bar) | Tiles: labels, shading, legend, headlines, what is drawn and which panels are shown |
| Settings (top bar gear) | Skin, close-up imagery, opening animation, surface view default, sky view transition, YouTube controls, layout reset, hints (on or off, show again), restore defaults |
| `H` or `?` | Show all controls in the app |

## Where the data comes from

[CelesTrak](https://celestrak.org) (satellite orbits, optionally [Space-Track](https://www.space-track.org) with a login), [Launch Library 2](https://thespacedevs.com/llapi) (launches), [Spaceflight News](https://www.spaceflightnewsapi.net), NASA DSN Now, [JPL Horizons](https://ssd.jpl.nasa.gov/horizons/) (probes, and the positions of the planets, dwarf planets and major moons, with an analytic fallback offline) and [wheretheiss.at](https://wheretheiss.at) plus the ISS Lightstreamer feed (ISS). The About tab reads [Wikipedia](https://www.wikipedia.org) (found through Wikidata) and, with a free token, [ESA DISCOS](https://discosweb.esoc.esa.int/); the Sky view's image card reads [MAST](https://archive.stsci.edu/) (Hubble, JWST). Both fetch only for the object you open. If CelesTrak is blocked on your network, see the troubleshooting section of the [reference](docs/reference.md#celestrak-blocked-or-unreachable).

## How it is organised

An npm workspaces monorepo:

- `packages/core`: shared model (bodies, frames, orbit providers, the clock).
- `apps/web`: React and three.js client, plus the data engine (a worker that polls the feeds and caches them in IndexedDB).
- `apps/relay`: the allow-listed pass-through for upstreams without CORS headers, with an in-memory hourly cache for the rate-limited ones (the [standard: where data is fetched](docs/reference.md#standard-where-data-is-fetched)), and a Node static host for `npm run serve`.

## More documentation

- [Reference](docs/reference.md): every feature, control, setting, data source and known issue in detail.
- [Standard: where data is fetched](docs/reference.md#standard-where-data-is-fetched): rate-limited APIs through the relay's hourly cache, streaming data direct, credentials never cached, a new cached source needs its request shape registered.
- [Data-worker contract](docs/CONTRACT.md): the methods, messages, topics and errors between the page and the data engine, and entity conventions.
- [Frames of reference](docs/frames.md): how the frame, lock and orbit-line rules work, and the sky pointing maths.
- [Models](docs/models.md): how an object gets its shape (sphere, ellipsoid, procedural model, glb mesh), the body surface maps, and how assets are loaded and freed.
- [Performance](docs/perf.md): where the time goes with large catalogs (2 k to 1 M objects).

## Credits

Sky view: [Aladin Lite](https://aladin.cds.unistra.fr/AladinLite/) 3.8.2 (CDS, Strasbourg; GPL-3) is shipped unmodified in `apps/web/public/vendor/aladin-lite-3.8.2/` with its licence and notice, so the app loads no script from a CDN. Earth imagery: NASA Blue Marble and NASA GIBS. Moon: three.js example texture from NASA LRO imagery. Mars: USGS Astrogeology / NASA Viking MDIM 2.1. Other planets, moons and dwarf planets: USGS Astrogeology planetary WMS (MESSENGER, Magellan, Galileo, Voyager, Cassini, Dawn, New Horizons) and, for Jupiter, the NASA/JPL/Space Science Institute Cassini cylindrical map (PIA07782). Maps are streamed by the browser on first use and cached in IndexedDB; none is committed. Sky surveys: HiPS served by the CDS, Strasbourg, and its partners.

## License

GNU GPL v3, see [LICENSE](LICENSE).
