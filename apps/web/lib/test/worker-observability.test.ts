import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const src = readFileSync(new URL('../../cloudflare.config.ts', import.meta.url), 'utf8');
const block = src.slice(src.indexOf('observability:'));

test('the Worker config declares observability, so a deploy keeps logs on', () => {
  assert.ok(src.includes('observability:'), 'observability block present');
  assert.match(block, /enabled:\s*true/);
  assert.match(block, /logs:\s*\{[^}]*enabled:\s*true/);
  assert.match(block, /invocationLogs:\s*true/);
  assert.match(block, /persist:\s*true/);
});

test('logpush stays off', () => {
  assert.ok(!/logpush:\s*true/.test(src));
});
