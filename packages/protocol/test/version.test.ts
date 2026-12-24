import { describe, expect, it } from 'vitest';

import { compareVersions, PROTOCOL_VERSION, versionMismatchHint } from '../src/index.js';

describe('protocol', () => {
  it('pins the wire protocol version', () => {
    expect(PROTOCOL_VERSION).toBe(1);
  });
});

describe('version mismatch', () => {
  it('compares numerically and says which side to update', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(versionMismatchHint('0.4.0', '0.4.0')).toBeUndefined();
    expect(versionMismatchHint('0.9.0', '0.9.1')).toBeUndefined();
    expect(versionMismatchHint('0.9.2', '0.9.1')).toBeUndefined();
    expect(versionMismatchHint('1.9.0', '0.9.0')).toContain('update the tabpilot command');
    expect(versionMismatchHint('0.2.1', '0.4.0')).toContain('reload TabPilot');
    expect(versionMismatchHint('0.5.0', '0.4.0')).toContain('update the tabpilot command');
  });
});
