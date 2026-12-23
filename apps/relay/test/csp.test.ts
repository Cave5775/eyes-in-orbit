import { readFileSync } from 'node:fs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { contentSecurityPolicy, inlineScriptHash, inlineScripts } from '../src/csp';
import { createNodeServer } from '../src/node';

const indexHtml = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
const directive = (policy: string, name: string) => policy.split('; ').find((d) => d.startsWith(`${name} `)) ?? '';

describe('content security policy', () => {
  it('allows exactly the inline script(s) of apps/web/index.html, by hash', () => {
    const scripts = inlineScripts(indexHtml);
    expect(scripts.length).toBe(1); // the skin script; a second inline script would need a second look
    const policy = contentSecurityPolicy(scripts.map(inlineScriptHash));
    expect(directive(policy, 'script-src')).toContain(inlineScriptHash(scripts[0]));
    // the hash is of the LF text (the browser normalises CRLF), so a checkout with either line ending matches
    expect(inlineScriptHash(scripts[0].replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'))).toBe(inlineScriptHash(scripts[0]));
    expect(inlineScriptHash(`${scripts[0]} `)).not.toBe(inlineScriptHash(scripts[0]));
  });

  it('keeps script-src strict and the fixed directives in place', () => {
    const policy = contentSecurityPolicy(["'sha256-x'"]);
    const script = directive(policy, 'script-src');
    expect(script).toBe("script-src 'self' 'sha256-x' 'wasm-unsafe-eval'");
    expect(script).not.toMatch(/unsafe-inline|unsafe-eval'(?!$)|https?:|\*/);
    expect(script.split(' ')).not.toContain("'unsafe-eval'");
    for (const d of ["worker-src 'self' blob:", "object-src 'none'", "base-uri 'self'", "frame-ancestors 'self'", "form-action 'self'"]) expect(policy.split('; ')).toContain(d);
    expect(policy).toContain("style-src 'self' 'unsafe-inline'");
    expect(directive(policy, 'connect-src')).toMatch(/https: wss:/);
  });

  describe('on the static host', () => {
    const base = mkdtempSync(join(tmpdir(), 'eio-csp-'));
    mkdirSync(join(base, 'assets'));
    mkdirSync(join(base, 'vendor', 'x-1.0.0'), { recursive: true });
    writeFileSync(join(base, 'index.html'), indexHtml);
    writeFileSync(join(base, 'assets', 'worker-1.js'), 'export {}');
    writeFileSync(join(base, 'vendor', 'x-1.0.0', 'lib.js'), 'export {}');
    const server = createNodeServer({ webDist: base, fetch: async () => new Response('no') });
    const up = new Promise<string>((res) => server.listen(0, '127.0.0.1', () => res(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
    afterAll(async () => { await new Promise((r) => server.close(r)); rmSync(base, { recursive: true, force: true }); });

    it('sends the policy on the page, on scripts (a worker takes its policy from its script) and on vendored files', async () => {
      const url = await up;
      const want = contentSecurityPolicy(inlineScripts(indexHtml).map(inlineScriptHash));
      for (const p of ['/', '/assets/worker-1.js', '/vendor/x-1.0.0/lib.js']) {
        const r = await fetch(url + p);
        expect(r.status).toBe(200);
        expect(r.headers.get('content-security-policy')).toBe(want);
        await r.arrayBuffer();
      }
    });

    it('serves a vendored file as JavaScript, cached for good; the page is revalidated', async () => {
      const url = await up;
      const v = await fetch(`${url}/vendor/x-1.0.0/lib.js`);
      expect(v.headers.get('content-type')).toMatch(/^text\/javascript/);
      expect(v.headers.get('cache-control')).toContain('immutable');
      await v.arrayBuffer();
      const h = await fetch(`${url}/`);
      expect(h.headers.get('cache-control')).toBe('no-cache');
      await h.arrayBuffer();
    });

    it('follows a rebuilt page: the policy matches the bytes sent, and HEAD answers the same headers', async () => {
      const url = await up;
      const next = '<!doctype html><script>var é = 2;</script>';
      writeFileSync(join(base, 'index.html'), next);
      try {
        const r = await fetch(`${url}/some/route`);
        expect(await r.text()).toBe(next);
        expect(r.headers.get('content-security-policy')).toBe(contentSecurityPolicy([inlineScriptHash('var é = 2;')]));
        expect(r.headers.get('cache-control')).toBe('no-cache');
        const head = await fetch(`${url}/`, { method: 'HEAD' });
        expect(head.headers.get('content-length')).toBe(String(Buffer.byteLength(next)));
        expect(head.headers.get('content-security-policy')).toBe(r.headers.get('content-security-policy'));
      } finally {
        writeFileSync(join(base, 'index.html'), indexHtml);
      }
    });

    it('never marks a missing file as cacheable, and leaves the relay its own stricter policy', async () => {
      const url = await up;
      const miss = await fetch(`${url}/vendor/x-1.0.0/nope.js`);
      expect(miss.status).toBe(404);
      expect(miss.headers.get('cache-control')).toBeNull();
      const relay = await fetch(`${url}/relay`);
      expect(relay.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    });
  });
});
