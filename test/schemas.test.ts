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
    expect(ReviewReply.safeParse(ok).success).toBe(true);
    expect(ReviewReply.safeParse({ ...ok, summary: long(1501) }).success).toBe(false);
    const many = Array.from({ length: 31 }, () => finding());
    expect(ReviewReply.safeParse({ ...ok, findings: many }).success).toBe(false);
    expect(ReviewReply.safeParse({ ...ok, findings: [finding({ what: long(601) })] }).success).toBe(false);
    expect(ReviewReply.safeParse({ ...ok, findings: [finding({ why: long(601) })] }).success).toBe(false);
  });

  it('gate and build strings and lists are capped', () => {
    expect(GateReply.safeParse(gate()).success).toBe(true);
    expect(GateReply.safeParse(gate({ reason: long(2001) })).success).toBe(false);
    expect(GateReply.safeParse(gate({ questions: [long(601)] })).success).toBe(false);
    const questions = Array.from({ length: 31 }, () => 'q');
    expect(GateReply.safeParse(gate({ questions })).success).toBe(false);
    const requirement = { summary: long(2001), criteria: ['c'], assumed: [] };
    expect(GateReply.safeParse(gate({ requirement })).success).toBe(false);
    const criteria = Array.from({ length: 31 }, () => 'c');
    expect(GateReply.safeParse(gate({ requirement: { summary: 's', criteria, assumed: [] } })).success).toBe(false);
    expect(BuildReply.safeParse({ summary: long(2000) }).success).toBe(true);
    expect(BuildReply.safeParse({ summary: long(2001) }).success).toBe(false);
  });
});
