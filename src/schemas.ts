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
