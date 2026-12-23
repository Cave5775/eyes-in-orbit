import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ICON_IDS, MenuIcon } from '../src/ui/menu-icons';
import { SettingsPanel } from '../src/ui/SettingsMenu';
import { ViewPanel } from '../src/ui/ViewMenu';

const inputs = (html: string) => html.match(/<input [^>]*>/g) ?? [];
const attr = (tag: string, name: string) => new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1];
const names = (html: string) => inputs(html).map((i) => attr(i, 'aria-label')!.replace(/&#x27;/g, "'"));

/** Every control names a description that exists: the hint left the surface, not the control. */
function described(html: string): void {
  const controls = [...inputs(html), ...(html.match(/<button [^>]*>/g) ?? []).filter((b) => !b.includes('class="chip"'))];
  for (const c of controls) {
    const id = attr(c, 'aria-describedby');
    expect(id, c).toBeDefined();
    expect(html, c).toMatch(new RegExp(`<span id="${id}" hidden="">[^<]+</span>`));
  }
}

describe('menu icons', () => {
  it('draws every icon on the 16 px grid in currentColor', () => {
    for (const id of ICON_IDS) {
      const html = renderToStaticMarkup(createElement(MenuIcon, { id }));
      expect(html, id).toContain('viewBox="0 0 16 16"');
      expect(html, id).toContain('stroke="currentColor"');
      expect(html, id).not.toMatch(/#[0-9a-f]{3}/i);
    }
  });
});

describe('View menu', () => {
  const html = renderToStaticMarkup(createElement(ViewPanel));
  it('keeps every toggle, as checkboxes under three headings', () => {
    expect(names(html)).toEqual([
      'Labels', 'Sunlight shading', 'Colour legend', 'News ticker',
      'Draw everything', 'Highlight', 'Minor planets',
      'Objects', 'Selection', 'Launches', 'Observatories',
    ]);
    for (const i of inputs(html)) expect(attr(i, 'type')).toBe('checkbox');
    expect(html.match(/<legend>[^<]+/g)).toEqual(['<legend>Scene', '<legend>What is drawn', '<legend>Panels']);
    described(html);
  });
  it('warns of the download before Minor planets is pressed', () => {
    expect(html).toContain('<span class="tile-badge" aria-hidden="true">70 MB</span>');
  });
});

describe('Settings menu', () => {
  const html = renderToStaticMarkup(createElement(SettingsPanel));
  const radios = (group: string) => inputs(html).filter((i) => attr(i, 'name') === group);
  it('keeps every setting: two radio groups with one choice each, the switches and the actions', () => {
    expect(radios('skin').map((i) => attr(i, 'value'))).toEqual(['orbit', 'classic', 'terminal', 'mission']);
    expect(radios('sky-transition').map((i) => attr(i, 'value'))).toEqual(['crossfade', 'iris', 'zoom', 'sweep', 'cut']);
    for (const g of ['skin', 'sky-transition']) expect(radios(g).filter((i) => i.includes('checked=""'))).toHaveLength(1);
    expect(names(html.replace(/<input type="radio"[^>]*>/g, ''))).toEqual([
      'Close-up Earth imagery', 'Opening animation', 'Surface view near the Earth', 'Smooth camera',
      'Move the globe clear of windows', "YouTube's own controls", 'Hints',
    ]);
    for (const b of ['Reset layout', 'Show hints again', 'Restore defaults']) expect(html).toContain(`</svg>${b}</button>`);
    described(html);
  });
  it('disables the actions there is nothing to do for', () => {
    expect(html.match(/<button class="key" disabled=""/g)).toHaveLength(3);
  });
});
