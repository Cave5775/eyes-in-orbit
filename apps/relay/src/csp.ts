// The Content-Security-Policy for the app's own files (HTML, scripts, workers, assets). The relay's answers keep their own
// stricter policy (handler.ts). One definition, used by node.ts and by the copyable header in docs/reference.md.
//
// What protects the credentials (kept in IndexedDB on the app origin) is `script-src`: only this origin's scripts, plus the one
// inline skin script of index.html by its hash, run. No third-party script (Aladin Lite is vendored under /vendor/), no
// 'unsafe-inline'. The other fetch directives are deliberately wide, because the app really talks to open-ended hosts: launch and
// Wikipedia images, HiPS survey servers (CDS, IRSA, ESA, CASDA, MAST, CXC, ... and mirrors), the data providers the engine
// worker calls directly with the user's own keys, the ISS Lightstreamer socket and embedded stream players. So `img-src`,
// `connect-src`, `media-src` and `frame-src` limit the scheme (https, wss), not the host: they do NOT stop a script that
// already runs from sending data out. They are there to keep plain http, ftp and file out.
//
// 'wasm-unsafe-eval' is needed for Aladin Lite 3.8.2's embedded WebAssembly (probed: without it the Sky view cannot start); it
// allows compiling WebAssembly, not eval(). There is no 'unsafe-eval': 3.8.2 starts, loads a survey and draws without it (its
// wasm-bindgen glue contains a `new Function`, which the start-up path does not reach; probe again on an update). worker-src
// needs blob: because Aladin starts a worker from a blob URL (probed: a violation is reported without it).
import { createHash } from 'node:crypto';

/** The inline skin script of apps/web/index.html, as the browser hashes it (line breaks normalised to LF). */
export function inlineScriptHash(script: string): string {
  return `'sha256-${createHash('sha256').update(script.replace(/\r\n?/g, '\n'), 'utf8').digest('base64')}'`;
}

/** The text of the inline (no `src`) scripts of an HTML page. */
export function inlineScripts(html: string): string[] {
  return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
}

/** The policy as a header value; `scriptHashes` are the `'sha256-...'` sources of the inline scripts. */
export function contentSecurityPolicy(scriptHashes: string[]): string {
  return [
    `default-src 'self'`,
    `script-src 'self' ${scriptHashes.join(' ')} 'wasm-unsafe-eval'`.replace(/ +/g, ' '),
    `worker-src 'self' blob:`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data: blob: https:`,
    `media-src 'self' data: blob: https: http:`,
    `font-src 'self' data:`,
    `connect-src 'self' https: wss: data: blob:`,
    `frame-src https: http:`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    `frame-ancestors 'self'`,
  ].join('; ');
}
