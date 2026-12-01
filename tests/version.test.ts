import { describe, expect, it } from 'vitest';
import { PIPELINE_VERSION } from '../src/version';

describe('version', () => {
  it('is semver', () => {
    expect(PIPELINE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
