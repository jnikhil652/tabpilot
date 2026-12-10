import { describe, expect, it } from 'vitest';

import {
  TabsAdoptInputSchema,
  TabsAdoptOutputSchema,
  ToolCallMessageSchema,
} from '../src/index.js';

describe('tabs_adopt schema', () => {
  it('accepts exactly one selector, with title only beside url', () => {
    expect(TabsAdoptInputSchema.safeParse({ tabId: 4 }).success).toBe(true);
    expect(TabsAdoptInputSchema.safeParse({ active: true }).success).toBe(true);
    expect(TabsAdoptInputSchema.safeParse({ url: 'docs.example' }).success).toBe(true);
    expect(TabsAdoptInputSchema.safeParse({ url: ' docs.example ', title: ' Guide ' }).success).toBe(
      true,
    );

    const trimmed = TabsAdoptInputSchema.safeParse({ url: ' docs.example ', title: ' Guide ' });
    expect(trimmed.success).toBe(true);
    if (trimmed.success) {
      expect(trimmed.data).toEqual({ url: 'docs.example', title: 'Guide' });
    }

    for (const args of [
      {},
      { tabId: 4, active: true },
      { tabId: 4, url: 'docs.example' },
      { active: true, url: 'docs.example' },
      { title: 'Guide' },
      { tabId: 4, title: 'Guide' },
      { active: true, title: 'Guide' },
      { active: false },
      { url: '' },
      { url: 'docs.example', extra: true },
    ]) {
      const parsed = TabsAdoptInputSchema.safeParse(args);
      expect(parsed.success, JSON.stringify(args)).toBe(false);
    }

    const both = TabsAdoptInputSchema.safeParse({ tabId: 1, url: 'x' });
    expect(both.success).toBe(false);
    if (!both.success) {
      expect(both.error.issues.some((issue) => issue.message.includes('exactly one'))).toBe(true);
    }

    const titleOnly = TabsAdoptInputSchema.safeParse({ title: 'Guide' });
    expect(titleOnly.success).toBe(false);
    if (!titleOnly.success) {
      expect(titleOnly.error.issues.some((issue) => issue.message.includes('title'))).toBe(true);
    }
  });

  it('parses a successful adopt and an unadopted candidate list', () => {
    expect(
      TabsAdoptOutputSchema.safeParse({
        tabId: 4,
        url: 'https://docs.example',
        title: 'Docs',
      }).success,
    ).toBe(true);
    expect(
      TabsAdoptOutputSchema.safeParse({
        adopted: false,
        message: 'several tabs match — call tabs_adopt again with one tabId',
        candidates: [
          { tabId: 2, title: 'A', url: 'https://a.example' },
          { tabId: 9, title: 'B', url: 'https://b.example' },
        ],
      }).success,
    ).toBe(true);
    expect(TabsAdoptOutputSchema.safeParse({ adopted: false, candidates: [] }).success).toBe(
      false,
    );
    expect(
      TabsAdoptOutputSchema.safeParse({
        adopted: false,
        candidates: [{ tabId: 1, title: 'Only', url: 'https://only.example' }],
      }).success,
    ).toBe(false);
  });

  it('rejects a tool_call that does not carry exactly one selector', () => {
    const call = {
      type: 'tool_call' as const,
      id: 'c1',
      sessionId: 'sess_a3f',
      tool: 'tabs_adopt' as const,
      args: { active: true },
    };
    expect(ToolCallMessageSchema.safeParse(call).success).toBe(true);
    expect(ToolCallMessageSchema.safeParse({ ...call, args: { url: 'docs', title: 'Guide' } }).success).toBe(
      true,
    );
    expect(ToolCallMessageSchema.safeParse({ ...call, args: {} }).success).toBe(false);
    expect(
      ToolCallMessageSchema.safeParse({ ...call, args: { tabId: 1, active: true } }).success,
    ).toBe(false);
  });
});
