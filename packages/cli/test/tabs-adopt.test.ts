import { describe, expect, it } from 'vitest';

import { parseCliToolArgs } from '../src/cli-tools.js';

describe('tabs_adopt CLI flags', () => {
  it('keeps a positional tab id and accepts --active, --url and --title', () => {
    expect(parseCliToolArgs('tabs_adopt', ['12'])).toMatchObject({
      tool: 'tabs_adopt',
      args: { tabId: 12 },
    });
    expect(parseCliToolArgs('tabs_adopt', ['--tab-id', '4'])).toMatchObject({
      tool: 'tabs_adopt',
      args: { tabId: 4 },
    });
    expect(parseCliToolArgs('tabs_adopt', ['--active'])).toMatchObject({
      tool: 'tabs_adopt',
      args: { active: true },
    });
    expect(parseCliToolArgs('tabs_adopt', ['--url', 'docs.example', '--title', 'Guide'])).toMatchObject({
      tool: 'tabs_adopt',
      args: { url: 'docs.example', title: 'Guide' },
    });
  });
});
