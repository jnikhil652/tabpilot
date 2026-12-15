import { describe, expect, it } from 'vitest';

import { isSupersededNewTabEvent } from '../src/background/tools';

describe('flow startup navigation events', () => {
  it.each(['chrome://newtab/', 'chrome://new-tab-page/'])('ignores superseded %s events only when opted in', (url) => {
    expect(isSupersededNewTabEvent({ tabId: 7, frameId: 0, url }, 7, true)).toBe(true);
    expect(isSupersededNewTabEvent({ tabId: 7, frameId: 0, url }, 7, false)).toBe(false);
  });

  it('does not ignore another tab, child frame, or network navigation error', () => {
    expect(isSupersededNewTabEvent({ tabId: 8, frameId: 0, url: 'chrome://newtab/' }, 7, true)).toBe(false);
    expect(isSupersededNewTabEvent({ tabId: 7, frameId: 1, url: 'chrome://newtab/' }, 7, true)).toBe(false);
    expect(isSupersededNewTabEvent({ tabId: 7, frameId: 0, url: 'https://app.example/' }, 7, true)).toBe(false);
    expect(isSupersededNewTabEvent({ tabId: 7, frameId: 0, url: 'chrome://new-tab-page-evil/' }, 7, true)).toBe(false);
  });
});
