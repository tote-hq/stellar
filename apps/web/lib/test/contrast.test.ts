import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * WCAG 1.4.3 for the colours that are easy to get wrong because they are
 * meant to look faint. The composer placeholder was rgba(espresso, .45),
 * which composites to 2.8:1 on white.
 */

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../app/globals.css'), 'utf8');

function token(name: string): string {
  const m = css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`));
  assert.ok(m, `--${name} is not a #rrggbb token`);
  return m[1]!;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

function rule(selector: string): string {
  const at = css.indexOf(`${selector} {`);
  assert.ok(at >= 0, `${selector} is not in globals.css`);
  return css.slice(at, css.indexOf('}', at));
}

test('the composer placeholder clears 4.5:1 on the field and on the page', () => {
  const placeholder = token('placeholder');
  assert.ok(ratio(placeholder, '#ffffff') >= 4.5, `on --surface: ${ratio(placeholder, '#ffffff').toFixed(2)}`);
  assert.ok(ratio(placeholder, token('chg-offwhite')) >= 4.5, `on --bg: ${ratio(placeholder, token('chg-offwhite')).toFixed(2)}`);
});

test('the modo real badge is espresso on sunflower, and clears 4.5:1', () => {
  const body = rule(".mode-badge[data-mode='mainnet']");
  assert.match(body, /background:\s*var\(--brand\)/);
  assert.match(body, /color:\s*var\(--brand-ink\)/);
  // --brand and --brand-ink are aliases; check what they resolve to.
  assert.match(css, /--brand:\s*var\(--chg-sunflower\)/);
  assert.match(css, /--brand-ink:\s*var\(--chg-espresso\)/);
  const r = ratio(token('chg-espresso'), token('chg-sunflower'));
  assert.ok(r >= 4.5, `espresso on sunflower: ${r.toFixed(2)}`);
});

test('UI-09 checkout screen text clears 4.5:1 in light and dark', () => {
  const screenCss = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../app/checkout-screen.css'), 'utf8');
  const block = (selector: string, from = 0) => {
    const at = screenCss.indexOf(selector, from);
    assert.ok(at >= 0, `${selector} is not in checkout-screen.css`);
    return screenCss.slice(at, screenCss.indexOf('}', at));
  };
  const light = block('.ck-screen {');
  assert.match(light, /color:\s*var\(--text\)/);
  assert.match(light, /background:\s*var\(--surface\)/);
  assert.match(block('.ck-screen-muted'), /color:\s*var\(--muted\)/);
  assert.match(css, /--text:\s*var\(--chg-espresso\)/);
  assert.match(css, /--surface:\s*#ffffff/);
  assert.equal(token('muted'), '#4a332c');
  const darkAt = screenCss.indexOf('@media (prefers-color-scheme: dark)');
  const dark = block('.ck-screen {', darkAt);
  assert.match(dark, /background:\s*#ffffff/);
  assert.match(dark, /color:\s*#2a1a14/);
  assert.match(block('.ck-screen-muted', darkAt), /#4a332c/);
  const plate = '#ffffff';
  const page = token('chg-offwhite');
  for (const [name, ink, ground] of [
    ['light title', token('chg-espresso'), plate],
    ['light secondary', token('muted'), plate],
    ['light title on the page', token('chg-espresso'), page],
    ['light secondary on the page', token('muted'), page],
    ['dark title', '#2a1a14', plate],
    ['dark secondary', '#4a332c', plate],
  ] as const) {
    const value = ratio(ink, ground);
    assert.ok(value >= 4.5, `${name}: ${value.toFixed(2)}`);
  }
});

test('--warn-ink still clears 4.5:1 on both surfaces it is used on', () => {
  const ink = token('warn-ink');
  assert.ok(ratio(ink, '#ffffff') >= 4.5, `on --surface: ${ratio(ink, '#ffffff').toFixed(2)}`);
  assert.ok(ratio(ink, token('chg-offwhite')) >= 4.5, `on --bg: ${ratio(ink, token('chg-offwhite')).toFixed(2)}`);
});
