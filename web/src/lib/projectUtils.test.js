import { describe, it, expect } from 'vitest';
import { formatCompactCount, formatTokens } from './projectUtils.js';


describe('formatTokens（用量可视化 token 格式化）', () => {
  it('从一千起每三位使用英文逗号', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(1000)).toBe('1,000');
    expect(formatTokens(9999)).toBe('9,999');
  });

  it('保留数值或数字字符串的完整 token 数', () => {
    expect(formatTokens(60_203_584)).toBe('60,203,584');
    expect(formatTokens('456000000')).toBe('456,000,000');
    expect(formatTokens(Number.MAX_SAFE_INTEGER)).toBe('9,007,199,254,740,991');
  });

  it('负值和空值显示为零', () => {
    expect(formatTokens(-5)).toBe('0');
    expect(formatTokens(undefined)).toBe('0');
  });
});

describe('formatCompactCount（侧栏用量计数）', () => {
  it.each([
    [0, '0'], [999, '999'], [1_000, '1K'], [7_152, '7.15K'],
    [999_999, '1M'], [1_000_000, '1M'], [517_850_061, '517.85M'],
    [999_999_999, '1B'], ['1250000000', '1.25B'],
  ])('将 %s 显示为 %s', (value, expected) => {
    expect(formatCompactCount(value)).toBe(expected);
  });
});
