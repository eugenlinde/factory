import { describe, expect, it } from 'vitest';
import { BuildReply, GateReply, ReviewReply } from '../src/schemas.js';

const long = (length: number): string => 'x'.repeat(length);

const finding = (over: Record<string, unknown> = {}) => ({
  severity: 'major',
  rule: 'no-test',
  file: 'src/a.ts',
  line: 1,
  what: 'w',
  why: 'y',
  ...over,
});

const gate = (over: Record<string, unknown> = {}) => ({
  verdict: 'green',
  kind: 'ready',
  questions: [],
  reason: '',
  requirement: { summary: 's', criteria: ['c'], assumed: [] },
  ...over,
});

describe('reply caps', () => {
  it('a review summary over 1500, more than 30 findings or a what or why over 600 is refused', () => {
    const ok = { reviewed: true, summary: long(1500), findings: [finding({ what: long(600), why: long(600) })] };
    const parsed1 = ReviewReply.safeParse(ok);
    expect(parsed1.success).toBe(true);
    const parsed2 = ReviewReply.safeParse({ ...ok, summary: long(1501) });
    expect(parsed2.success).toBe(false);
    const many = Array.from({ length: 31 }, () => finding());
    const parsed3 = ReviewReply.safeParse({ ...ok, findings: many });
    expect(parsed3.success).toBe(false);
    const parsed4 = ReviewReply.safeParse({ ...ok, findings: [finding({ what: long(601) })] });
    expect(parsed4.success).toBe(false);
    const parsed5 = ReviewReply.safeParse({ ...ok, findings: [finding({ why: long(601) })] });
    expect(parsed5.success).toBe(false);
  });

  it('gate and build strings and lists are capped', () => {
    const parsed6 = GateReply.safeParse(gate());
    expect(parsed6.success).toBe(true);
    const parsed7 = GateReply.safeParse(gate({ reason: long(2001) }));
    expect(parsed7.success).toBe(false);
    const parsed8 = GateReply.safeParse(gate({ questions: [long(601)] }));
    expect(parsed8.success).toBe(false);
    const questions = Array.from({ length: 31 }, () => 'q');
    const parsed9 = GateReply.safeParse(gate({ questions }));
    expect(parsed9.success).toBe(false);
    const requirement = { summary: long(2001), criteria: ['c'], assumed: [] };
    const parsed10 = GateReply.safeParse(gate({ requirement }));
    expect(parsed10.success).toBe(false);
    const criteria = Array.from({ length: 31 }, () => 'c');
    const parsed11 = GateReply.safeParse(gate({ requirement: { summary: 's', criteria, assumed: [] } }));
    expect(parsed11.success).toBe(false);
    const parsed12 = BuildReply.safeParse({ summary: long(2000) });
    expect(parsed12.success).toBe(true);
    const parsed13 = BuildReply.safeParse({ summary: long(2001) });
    expect(parsed13.success).toBe(false);
  });
});
