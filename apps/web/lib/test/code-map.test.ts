import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// Paths are backticked strings that contain a slash or end in a known extension.
// A trailing /* refers to the parent folder. Line numbers (path:123) are rejected.

const repoRoot = decodeURIComponent(new URL('../../../../', import.meta.url).pathname);
const mapPath = join(repoRoot, 'docs/code-map.md');

const KNOWN_EXT =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|md|py|json|rs|toml|sql|sh|html|css|txt|yml|yaml)$/;

function lineCount(text: string): number {
  if (text.length === 0) return 0;
  const parts = text.split('\n');
  return text.endsWith('\n') ? parts.length - 1 : parts.length;
}

function repoPaths(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/`([^`]+)`/g)) {
    const token = (match[1] ?? '').trim();
    if (token.includes('/') || KNOWN_EXT.test(token)) found.push(token);
  }
  return found;
}

function pathExists(token: string): boolean {
  const rel = token.endsWith('/*') ? token.slice(0, -2) : token;
  return existsSync(join(repoRoot, rel));
}

test('code map stays a coarse index of real paths', () => {
  const text = readFileSync(mapPath, 'utf8');
  const lines = lineCount(text);
  if (lines >= 200) {
    throw new Error(`docs/code-map.md has ${lines} lines; keep it under 200`);
  }
  const paths = repoPaths(text);
  if (paths.length === 0) {
    throw new Error('docs/code-map.md has no repo paths');
  }
  const numbered = paths.filter((entry) => /:\d+/.test(entry));
  if (numbered.length > 0) {
    throw new Error(`paths must not include line numbers: ${numbered.join(', ')}`);
  }
  const missing = paths.filter((entry) => !pathExists(entry));
  if (missing.length > 0) {
    throw new Error(`missing paths:\n${missing.join('\n')}`);
  }
});
