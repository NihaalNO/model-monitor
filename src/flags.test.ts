import { describe, expect, it } from 'vitest';
import { flagDefaults, flagNames, resolveFlags } from './flags';

describe('feature flags', () => {
  it('defaults every flag to enabled when no build-time values exist', () => {
    expect(resolveFlags({})).toEqual(flagDefaults);
    expect(flagNames.every(n => flagDefaults[n])).toBe(true);
  });
  it('applies boolean build-time values and ignores unknown or malformed entries', () => {
    const flags = resolveFlags({ llama_bench: false, history_export: 'no', unknown_flag: false });
    expect(flags.llama_bench).toBe(false);
    expect(flags.history_export).toBe(true);
    expect(flags).not.toHaveProperty('unknown_flag');
  });
});
