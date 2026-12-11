import { readFileSync, readdirSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HunterCore } from '../src/components/HunterCore';
import { BrandMark } from '../src/components/Brand';

const src = (rel: string) => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8');

describe('the Hunter Core (owner, 11 Dec 2026: the plain yellow moon must become something cooler and relevant)', () => {
  it('resting sleeps: closed lens, Zzz, no radar sweep and no sonar', () => {
    const html = renderToStaticMarkup(<HunterCore mood="resting" />);
    expect(html).toContain('sb-hunter-core--resting');
    expect(html).toContain('hc-zzz');
    expect(html).not.toContain('hc-sweep');
    expect(html).not.toContain('hc-ping');
    expect(html).not.toContain('hc-iris-scan');
  });

  it('hunting works: scanning lens, radar sweep and pings, no Zzz', () => {
    const html = renderToStaticMarkup(<HunterCore mood="hunting" />);
    expect(html).toContain('sb-hunter-core--hunting');
    expect(html).toContain('hc-sweep');
    expect(html).toContain('hc-ping');
    expect(html).toContain('hc-iris-scan');
    expect(html).not.toContain('hc-zzz');
  });

  it('all three hunters orbit in both moods, each on its own coin', () => {
    for (const mood of ['resting', 'hunting'] as const) {
      const html = renderToStaticMarkup(<HunterCore mood={mood} />);
      for (const hunter of ['new_token', 'momentum', 'p6']) {
        expect(html).toContain(`data-hunter-badge="${hunter}"`);
      }
      // Decorative only: the heading beside it carries the meaning.
      expect(html).toContain('aria-hidden="true"');
    }
  });

  it('two cores on one page never share gradient ids', () => {
    const html = renderToStaticMarkup(
      <>
        <HunterCore mood="resting" />
        <HunterCore mood="hunting" />
        <BrandMark />
        <BrandMark />
      </>,
    );
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(10);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('the plain moon and the old emoji faces are gone from every page', () => {
    const dirs = ['pages', 'components'];
    const files = [
      ...dirs.flatMap((d) => readdirSync(new URL(`../src/${d}`, import.meta.url)).map((f) => `${d}/${f}`)),
      'App.tsx',
    ].filter((f) => f.endsWith('.tsx'));
    for (const f of files) {
      expect(src(f), f).not.toContain('sb-moon');
      expect(src(f), f).not.toContain('🌕');
    }
    // Every empty card that wore an emoji wears the core now, mood wired
    // to the real engine state wherever the page knows it.
    expect(src('pages/Rumah.tsx')).toContain("home.running && !home.paused ? 'hunting' : 'resting'");
    expect(src('pages/Posisi.tsx')).toContain("home.running && !home.paused ? 'hunting' : 'resting'");
    expect(src('pages/Brain.tsx')).toContain("brain.running && !brain.paused ? 'hunting' : 'resting'");
    expect(src('components/SahabatLayout.tsx')).toContain('<HunterCore');
    expect(src('pages/Catatan.tsx')).toContain('<HunterCore');
    expect(src('App.tsx')).toContain('<HunterCore');
  });

  it('motion is ambient CSS with a still picture for reduced motion', () => {
    const css = src('styles/sahabat.css');
    const core = css.slice(css.indexOf('The Hunter Core'));
    expect(core).toContain('--hc-orbit: 56s');
    expect(core).toContain('--hc-orbit: 16s');
    expect(core).toContain('@media (prefers-reduced-motion: reduce)');
    const still = core.slice(core.indexOf('@media (prefers-reduced-motion: reduce)'));
    for (const layer of ['hc-orbit', 'hc-sweep', 'hc-ping', 'hc-iris-scan', 'hc-z', 'hc-core']) {
      expect(still, layer).toContain(layer);
    }
    expect(still).toContain('animation: none');
  });
});
