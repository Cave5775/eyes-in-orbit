// Standalone host: serves apps/web/dist and mounts the relay at /relay (answers of the shared sources from the store that the collector fills on its own schedule, and the pass-through for the user's own accounts; no keys are read).
//   PORT (default 8080), HOST (default 127.0.0.1; 0.0.0.0 to listen on every interface),
//   WEB_DIST (default apps/web/dist), RELAY_ALLOWED_ORIGINS (comma list or *, default none = same-origin only),
//   RELAY_DATA_DIR, RELAY_COLLECT (default 1), RELAY_CONTACT: see host.ts
import { createReadStream, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRelay, type FetchLike } from './handler';
import { openRelayHost } from './host';
import type { RelayReader } from './store';
import { nodeListener } from './adapter';
import { contentSecurityPolicy, inlineScriptHash, inlineScripts } from './csp';
import { resolveStatic } from './static';

export interface NodeServerOptions {
  webDist: string;
  fetch?: FetchLike;
  allowedOrigins?: string[] | '*';
  /** the collected answers (default none: nothing is opened and nothing is collected unless the caller does it) */
  store?: RelayReader | null;
  userAgent?: string;
}

/** The policy for a page: the hashes of its own inline scripts. */
const pagePolicy = (html: string): string => contentSecurityPolicy(inlineScripts(html).map(inlineScriptHash));

/** The policy for the other files (scripts, workers, assets): that of the index.html at startup (no hashes when it is missing). */
function assetPolicy(webDist: string): string {
  try {
    return pagePolicy(readFileSync(join(webDist, 'index.html'), 'utf8'));
  } catch {
    return contentSecurityPolicy([]);
  }
}

export function createNodeServer(opts: NodeServerOptions): Server {
  const policy = assetPolicy(opts.webDist);
  const relay = nodeListener(createRelay({ fetch: opts.fetch ?? ((u, i) => fetch(u, i)), allowedOrigins: opts.allowedOrigins, store: opts.store ?? null, userAgent: opts.userAgent }));
  return createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/relay' || path.startsWith('/relay/')) {
      relay(req, res);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' }).end();
      return;
    }
    resolveStatic(opts.webDist, req.url ?? '/')
      .then(async (hit) => {
        if (!hit) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
          return;
        }
        // a page is read whole, so its hashes always belong to the bytes sent (a rebuild may replace the file at any time)
        const page = hit.type.startsWith('text/html') ? await readFile(hit.file) : undefined;
        res.writeHead(200, {
          'content-type': hit.type,
          'content-length': page ? page.byteLength : hit.size,
          'cache-control': hit.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
          'x-content-type-options': 'nosniff',
          // on every static file, not only the page: a worker's own policy comes from its script's response
          'content-security-policy': page ? pagePolicy(page.toString('utf8')) : policy,
        });
        if (req.method === 'HEAD') res.end();
        else if (page) res.end(page);
        else createReadStream(hit.file).on('error', () => res.destroy()).pipe(res);
      })
      .catch(() => {
        if (!res.headersSent) res.writeHead(500).end();
        else res.destroy();
      });
  });
}

function origins(v: string | undefined): string[] | '*' | undefined {
  if (!v) return undefined;
  return v.trim() === '*' ? '*' : v.split(',').map((s) => s.trim()).filter(Boolean);
}

// run as a program (not when imported by a test); compared as paths, case-insensitive on Windows
const norm = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
if (process.argv[1] && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url))) {
  const webDist = process.env.WEB_DIST ?? fileURLToPath(new URL('../../web/dist', import.meta.url));
  const port = Number(process.env.PORT ?? 8080);
  const host = process.env.HOST ?? '127.0.0.1';
  const relay = openRelayHost({ env: process.env, collectByDefault: true, fetch: (u, i) => fetch(u, i), log: (line) => console.log(line) });
  const server = createNodeServer({ webDist, allowedOrigins: origins(process.env.RELAY_ALLOWED_ORIGINS), store: relay.store, userAgent: relay.userAgent });
  server.on('close', relay.stop);
  // frees the lease, so the next start need not wait for it to expire
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      relay.stop();
      process.exit(0);
    });
  }
  server.listen(port, host, () => {
    console.log(`serving ${webDist} and /relay on http://${host}:${port}`);
    relay.start();
  });
}
