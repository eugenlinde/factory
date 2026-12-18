import { z } from 'zod';
import { RequirementSchema } from './state.js';

export const GateReply = z.object({
  verdict: z.enum(['green', 'red']),
  kind: z.enum(['ready', 'questions', 'out-of-reach']),
  questions: z.array(z.string()),
  reason: z.string(),
  requirement: RequirementSchema,
});

export const BuildReply = z.object({
  summary: z.string(),
});

export const ReviewReply = z.object({
  reviewed: z.boolean(),
  summary: z.string(),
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
      file: z.string(),
      line: z.number().nullable(),
      what: z.string(),
      why: z.string(),
    }),
  ),
});
