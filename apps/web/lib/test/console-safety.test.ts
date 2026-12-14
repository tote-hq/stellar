import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';

/**
 * Console lines go into the PostHog replay (#278), so a client console call
 * must not pass a personal value. This reads the source: every console call
 * in client code, with its string literals removed, names no identifier
 * that holds an address, a contact, a location or a secret.
 */
const ROOT = new URL('../../', import.meta.url).pathname;
const PERSONAL = /\b(address|publicKey|buyer|owner|email|phone|postal\w*|cp|street|city|dni|cuit|cvv|card\w*|password|passphrase|seed|mnemonic|secret|token|accessToken|cookie|answer|value)\b/i;
const CALL = /console\.(log|warn|error|info|debug|trace)\(/g;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next' || name === 'test' || name.startsWith('.')) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(tsx|ts)$/.test(name)) out.push(path);
  }
  return out;
}

function clientFile(path: string, text: string): boolean {
  if (path.endsWith('.tsx')) return true;
  return /^\s*['"]use client['"]/.test(text) || /\/lib\/use-[\w-]+\.ts$/.test(path) || path.endsWith('/lib/posthog.ts');
}

/** The argument text of each console call, string literals blanked. */
export function consoleArgs(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(CALL)) {
    let depth = 1;
    let i = (match.index ?? 0) + match[0].length;
    const start = i;
    let quote: string | null = null;
    for (; i < text.length && depth > 0; i += 1) {
      const c = text[i]!;
      if (quote) {
        if (c === '\\') i += 1;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'" || c === '`') quote = c;
      else if (c === '(') depth += 1;
      else if (c === ')') depth -= 1;
    }
    const args = text.slice(start, i - 1)
      .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, "''")
      .replace(/`(?:\\.|[^`\\])*`/g, (tpl) => tpl.replace(/^`[^$]*|}[^$`]*/g, ' '));
    out.push(args);
  }
  return out;
}

describe('console safety', () => {
  it('the detector catches a personal identifier and ignores the message text', () => {
    assert.equal(PERSONAL.test(consoleArgs("console.warn('[x] failed', wallet.address)")[0]!), true);
    assert.equal(PERSONAL.test(consoleArgs('console.log(`cp ${location.postalCode}`)')[0]!), true);
    assert.equal(PERSONAL.test(consoleArgs("console.warn('[x] address lookup failed', err)")[0]!), false);
  });

  it('no client console call passes a personal identifier', () => {
    const offenders: string[] = [];
    for (const path of walk(join(ROOT, 'components')).concat(walk(join(ROOT, 'app')), walk(join(ROOT, 'lib')))) {
      const text = readFileSync(path, 'utf8');
      if (!clientFile(path, text)) continue;
      for (const args of consoleArgs(text)) {
        const hit = args.match(PERSONAL);
        if (hit) offenders.push(`${relative(ROOT, path)}: ${hit[0]}`);
      }
    }
    assert.deepEqual(offenders, []);
  });
});
