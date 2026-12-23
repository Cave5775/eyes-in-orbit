import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_USER_AGENT } from '../src/handler';
import { openRelayHost, userAgentOf } from '../src/host';
import { celestrakKey } from '../src/shapes';
import { defaultStorePath, openSqliteStore } from '../src/store-sqlite';
import { MIN, T0, World } from './sim';

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).reverse().forEach((f) => f()));
function dir(): string {
  const d = mkdtempSync(join(tmpdir(), 'eio-host-'));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}
function open(env: Record<string, string>, collectByDefault = true, w = new World()) {
  const lines: string[] = [];
  const host = openRelayHost({ env, collectByDefault, fetch: (u, i) => w.fetch(u, i!), log: (l) => lines.push(l), collector: { now: w.now, monotonic: () => w.mono, timer: w.timer, random: () => 0.5 } });
  cleanup.push(host.stop);
  return { host, lines, w };
}

describe('relay host', () => {
  it('collects only after start(), keeps the answers across a restart and says what it does', async () => {
    const d = dir();
    const a = open({ RELAY_DATA_DIR: d, RELAY_CONTACT: 'https://ops.example.test/contact' });
    await a.w.advance(MIN);
    expect(a.w.sent).toHaveLength(0);
    a.host.start();
    await a.w.advance(20 * MIN);
    expect(a.w.of('celestrak')).toHaveLength(4);
    expect(a.w.sent[0].init.headers).toMatchObject({ 'user-agent': `${DEFAULT_USER_AGENT} (https://ops.example.test/contact)` });
    expect(a.lines).toEqual([`[relay] store ${join(d, 'relay.sqlite')}; collecting (one process per store at a time); next requests due: CelesTrak now, JPL Horizons now, NASA MMGIS now, MAST now`]);
    a.host.stop();
    a.host.stop();
    const b = open({ RELAY_DATA_DIR: d }, true, a.w);
    b.host.start();
    await b.w.advance(20 * MIN);
    expect(b.w.of('celestrak')).toHaveLength(4);
    expect(b.host.store!.read('celestrak', celestrakKey('active')).answer!.storedAt).toBe(T0 + MIN + 2000);
    expect(b.lines.join('\n')).toMatch(/RELAY_CONTACT is not set/);
    expect(b.lines.join('\n')).toMatch(/CelesTrak 2026-12-23T13:/);
  });

  it.each([[{ RELAY_COLLECT: '0' }, true, 0], [{}, false, 0], [{ RELAY_COLLECT: '1' }, false, 1], [{ RELAY_COLLECT: 'yes' }, true, 0]] as const)('%o, by default %s', async (env, byDefault, sends) => {
    const { host, lines, w } = open({ RELAY_DATA_DIR: dir(), ...env }, byDefault);
    host.start();
    await w.advance(5 * MIN);
    expect(w.sent.length > 0).toBe(!!sends);
    expect(host.store).not.toBeNull();
    expect(lines.some((l) => l.includes(sends ? '; collecting' : '; not collecting'))).toBe(true);
  });

  it('a store that cannot be opened, or one of another version: nothing is collected', async () => {
    const blocked = join(dir(), 'file');
    writeFileSync(blocked, 'x');
    const garbage = dir();
    writeFileSync(join(garbage, 'relay.sqlite'), 'this is not a database, it is only text'.repeat(50));
    const newer = dir();
    const db = new DatabaseSync(join(newer, 'relay.sqlite'));
    db.exec('PRAGMA user_version = 99');
    db.close();
    for (const d of [blocked, garbage, newer]) {
      const { host, lines, w } = open({ RELAY_DATA_DIR: d });
      host.start();
      await w.advance(60 * MIN);
      expect(w.sent, d).toHaveLength(0);
      expect(host.store).toBeNull();
      expect(lines.at(-1)).toMatch(/cannot be used, nothing is collected/);
    }
  });

  it('the default store is in the home folder, outside every checkout; opening one creates its folder', () => {
    expect(defaultStorePath()).toBe(join(homedir(), '.eyesinorbit', 'relay.sqlite'));
    const d = join(dir(), 'a', 'b');
    openSqliteStore(defaultStorePath(d)).close();
    expect(existsSync(join(d, 'relay.sqlite'))).toBe(true);
  });

  it('the contact goes into a header, so only plain text is taken', () => {
    expect(userAgentOf('ops@example.test')).toEqual({ userAgent: `${DEFAULT_USER_AGENT} (ops@example.test)` });
    for (const bad of ['a\r\nx: y', 'a\tb', 'caf\u00e9', 'a)b', 'x'.repeat(201)]) expect(userAgentOf(bad)).toMatchObject({ userAgent: DEFAULT_USER_AGENT, problem: expect.stringContaining('ignored') });
    expect(userAgentOf(undefined).userAgent).toBe(DEFAULT_USER_AGENT);
  });
});
