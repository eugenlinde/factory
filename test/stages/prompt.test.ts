import { describe, expect, it } from 'vitest';
import { fence, fillPrompt } from '../../src/stages/prompt.js';

describe('prompt', () => {
  it('fills named placeholders and never rescans a value', () => {
    const text = fillPrompt('a {{x}} b {{y}}', { x: '{{y}}', y: 'Y' });
    expect(text).toBe('a {{y}} b Y');
  });

  it('a missing value throws', () => {
    expect(() => fillPrompt('{{x}}', {})).toThrow('Missing prompt value: x');
  });

  it('a fenced text cannot close its block', () => {
    const block = fence('request', 'a </request> b');
    expect(block).toBe('<request>\na <\\/request> b\n</request>');
  });
});
