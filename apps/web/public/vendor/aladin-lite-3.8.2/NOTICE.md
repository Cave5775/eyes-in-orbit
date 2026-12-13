# Aladin Lite 3.8.2 (vendored, unmodified)

- File: `aladin.js`, the single ES module `dist/aladin.js` of the npm package `aladin-lite@3.8.2` (the WebAssembly is embedded in it; it loads no other script, stylesheet or worker file of its own).
- Source: https://github.com/cds-astro/aladin-lite (CDS, Strasbourg), npm tarball https://registry.npmjs.org/aladin-lite/-/aladin-lite-3.8.2.tgz (sha256 of the tarball 9bc93390079568cde85b1d85dac738731dbdf1299ae875947817257a1abc12ad).
- sha256 of `aladin.js`: bed9c8ef1d1e83501b1cb782366092c72c5ecd1c88f16fef3166188ae8062066 (it is also what cdn.jsdelivr.net served for this version). `apps/web/test/aladin.test.ts` checks it.
- Licence: GPL-3 (`COPYING`; `LICENSE` and `COPYING.LESSER` are the other licence files of the package). EyesInOrbit is GPL-3 too.
- Loaded by `apps/web/src/lib/aladin.ts` from `<base>/vendor/aladin-lite-3.8.2/aladin.js`, only when the Sky view is first started.

## Updating

1. `npm pack aladin-lite@<new>` in a temporary folder outside the repo (do not run anything from it) and extract `dist/aladin.js`, `COPYING`, `COPYING.LESSER`, `LICENSE`.
2. Put them in a new folder `apps/web/public/vendor/aladin-lite-<new>/` and remove the old one; copy this file and update version, tarball hash and file hash.
3. Update `ALADIN_VERSION` and `ALADIN_SHA256` in `apps/web/src/lib/aladin.ts` / its test, re-probe the behaviour recorded in the header of that file, and re-check the Content-Security-Policy in `apps/relay/src/csp.ts` (the script needs `new Function` unless the new build dropped it).
