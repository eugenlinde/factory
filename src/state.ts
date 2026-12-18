import { StateSchema } from '@langchain/langgraph';
import { z } from 'zod';

export const StageSchema = z.enum(['gate', 'build', 'verify', 'deploy']);
export const OutcomeSchema = z.enum(['done', 'again', 'back', 'red', 'escape']);

export const FindingSchema = z.object({
  source: z.enum(['diff', 'checks', 'ci', 'review', 'merge', 'deploy']),
  rule: z.string(),
  file: z.string().nullable(),
  line: z.number().nullable(),
  what: z.string(),
  why: z.string(),
});

export const RequirementSchema = z.object({
  summary: z.string(),
  criteria: z.array(z.string()),
  assumed: z.array(z.string()),
});

export const ChangeSchema = z.object({
  branch: z.string(),
  sha: z.string(),
  pull: z.number().nullable(),
});

export const StageResultSchema = z.object({
  outcome: OutcomeSchema,
  reason: z.string(),
  requirement: RequirementSchema.optional(),
  change: ChangeSchema.nullable().optional(),
  findings: z.array(FindingSchema).optional(),
  merged: z.boolean().optional(),
});

export type Stage = z.infer<typeof StageSchema>;
export type Outcome = z.infer<typeof OutcomeSchema>;
export type Finding = z.infer<typeof FindingSchema>;
export type Requirement = z.infer<typeof RequirementSchema>;
export type Change = z.infer<typeof ChangeSchema>;
export type StageResult = z.infer<typeof StageResultSchema>;

const InputSchema = z.object({
  source: z.literal('owner'),
  text: z.string(),
  notes: z.array(z.string()),
});

const LastSchema = z.object({
  stage: StageSchema,
  outcome: OutcomeSchema,
  reason: z.string(),
});

const RoundsSchema = z.object({
  builds: z.number(),
  tries: z.number(),
});

export const State = new StateSchema({
  runId: z.string(),
  input: InputSchema,
  requirement: RequirementSchema.nullable().default(null),
  change: ChangeSchema.nullable().default(null),
  merges: z.number().default(0),
  findings: z.array(FindingSchema).default(() => []),
  seen: z.array(z.string()).default(() => []),
  rounds: RoundsSchema.default(() => ({ builds: 0, tries: 0 })),
  last: LastSchema.nullable().default(null),
  guidance: z.array(z.string()).default(() => []),
  status: z.enum(['running', 'done']).default('running'),
  undeployed: z.boolean().default(false),
});

export type Run = typeof State.State;
