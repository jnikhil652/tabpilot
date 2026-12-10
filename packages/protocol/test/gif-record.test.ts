import { describe, expect, it } from 'vitest';

import { GifRecordInputSchema } from '../src/index.js';

describe('GifRecordInputSchema', () => {
  it('defaults click markers, labels and medium quality', () => {
    const parsed = GifRecordInputSchema.parse({ action: 'export' });
    expect(parsed.showClicks).toBe(true);
    expect(parsed.showLabels).toBe(true);
    expect(parsed.quality).toBe('medium');
    expect(parsed.fps).toBeUndefined();
    expect(parsed.delayMs).toBeUndefined();
    expect(parsed.maxWidth).toBeUndefined();
    expect(parsed.filename).toBeUndefined();
    expect(GifRecordInputSchema.parse({ action: 'start' }).quality).toBe('medium');
    expect(GifRecordInputSchema.parse({ action: 'stop' }).showLabels).toBe(true);
  });

  it('accepts presets, numeric quality, frame timing, size and filename on start or export', () => {
    expect(
      GifRecordInputSchema.parse({
        action: 'start',
        showClicks: false,
        showLabels: false,
        quality: 'high',
        fps: 8,
        maxWidth: 800,
        filename: ' demo.gif ',
      }),
    ).toMatchObject({
      action: 'start',
      showClicks: false,
      showLabels: false,
      quality: 'high',
      fps: 8,
      maxWidth: 800,
      filename: 'demo.gif',
    });

    expect(GifRecordInputSchema.parse({ action: 'export', quality: 1 }).quality).toBe(1);
    expect(GifRecordInputSchema.parse({ action: 'export', quality: 30 }).quality).toBe(30);
    expect(GifRecordInputSchema.parse({ action: 'export', quality: '10' }).quality).toBe(10);
    expect(GifRecordInputSchema.parse({ action: 'export', quality: 'low', delayMs: 40 })).toMatchObject({
      quality: 'low',
      delayMs: 40,
    });
  });

  it('rejects quality outside 1–30 and unknown names', () => {
    expect(GifRecordInputSchema.safeParse({ action: 'export', quality: 0 }).success).toBe(false);
    expect(GifRecordInputSchema.safeParse({ action: 'export', quality: 31 }).success).toBe(false);
    expect(GifRecordInputSchema.safeParse({ action: 'export', quality: 1.5 }).success).toBe(false);
    expect(GifRecordInputSchema.safeParse({ action: 'export', quality: 'ultra' }).success).toBe(false);
    expect(GifRecordInputSchema.safeParse({ action: 'export', fps: 0 }).success).toBe(false);
    expect(GifRecordInputSchema.safeParse({ action: 'export', maxWidth: -1 }).success).toBe(false);
  });
});
