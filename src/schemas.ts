import { z } from 'zod';

const TEXT_LIMIT = 2000;
const ITEM_LIMIT = 600;
const LIST_LIMIT = 30;
const REVIEW_SUMMARY_LIMIT = 1500;

const text = z.string().max(TEXT_LIMIT);
const item = z.string().max(ITEM_LIMIT);
const list = z.array(item).max(LIST_LIMIT);

export const GateReply = z.object({
  verdict: z.enum(['green', 'red']),
  kind: z.enum(['ready', 'questions', 'out-of-reach']),
  questions: list,
  reason: text,
  requirement: z.object({ summary: text, criteria: list, assumed: list }),
});

export const BuildReply = z.object({
  summary: text,
});

export const ReviewReply = z.object({
  reviewed: z.boolean(),
  summary: z.string().max(REVIEW_SUMMARY_LIMIT),
  findings: z.array(
    z.object({
      severity: z.enum(['critical', 'major']),
      rule: z.enum([
        'data-loss',
        'security',
        'cannot-start',
        'opposite-of-spec',
        'wrong-main-path',
        'criterion-not-met',
        'no-test',
        'unhandled-error',
        'project-rule',
      ]),
      file: item,
      line: z.number().nullable(),
      what: item,
      why: item,
    }),
  ).max(LIST_LIMIT),
});
