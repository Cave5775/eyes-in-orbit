import { afterAll, beforeAll } from 'vitest';
import { ALLOW_LIST } from '../src/handler';

/**
 * No cached source takes POST any more (the app only reads), but the plumbing tests (request body cap, replay on a redirect, the content type) need an
 * allowed POST route: this adds an uncached one for MAST's path for the length of a test file.
 */
export function allowPostForTests(): void {
  const entry = { origin: 'https://mast.stsci.edu', pathPrefix: '/api/v0/invoke', methods: ['POST'] };
  beforeAll(() => void (ALLOW_LIST as unknown as unknown[]).unshift(entry));
  afterAll(() => void (ALLOW_LIST as unknown as unknown[]).splice((ALLOW_LIST as unknown as unknown[]).indexOf(entry), 1));
}
