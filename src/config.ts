import { z } from 'zod';

export type Env = {
  forgeUrl: string;
  forgeToken: string;
  forgeRepo: string;
  claudeAuth: { name: 'CLAUDE_CODE_OAUTH_TOKEN' | 'ANTHROPIC_API_KEY'; value: string };
  dataDir: string;
  agentImage: string;
};

export type ProjectConfig = {
  setup: string | null;
  checks: { name: string; command: string }[];
  writablePaths: string[];
  outOfReach: string[];
  requiredChecks: string[];
  deploy: { command: string; rollback: string | null; healthUrl: string | null };
};

const nonEmpty = z.string().min(1);

const envSchema = z.object({
  FORGE_URL: z.string().regex(/^https:\/\/[^\s/]+[^\s]*$/),
  FORGE_TOKEN: z.string().regex(/^\S+$/),
  FORGE_REPO: z
    .string()
    .regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/)
    .refine((value) => !value.includes('..')),
  CLAUDE_CODE_OAUTH_TOKEN: z.string().regex(/^\S+$/).optional(),
  ANTHROPIC_API_KEY: z.string().regex(/^\S+$/).optional(),
  DATA_DIR: nonEmpty.default('./data'),
  AGENT_IMAGE: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._\/:@-]*$/)
    .default('factory-graph-agent'),
});

const relativePath = nonEmpty.refine(
  (value) => {
    const rawSegments = value.split('/');
    const segments = rawSegments.filter((segment) => segment !== '' && segment !== '.');
    const empty = segments.length === 0;
    const escapes = segments.includes('..');
    const absolute = value.startsWith('/');
    const factory = segments[0] === '.factory';
    const valid = !empty && !escapes && !absolute && !factory;
    return valid;
  },
  { message: 'path must be relative, inside the workspace and outside .factory' },
);

const projectSchema = z.strictObject({
  setup: nonEmpty.nullable().default(null),
  checks: z.array(z.strictObject({ name: nonEmpty, command: nonEmpty })).min(1),
  writablePaths: z.array(relativePath).default([]),
  outOfReach: z.array(nonEmpty).default([]),
  requiredChecks: z.array(nonEmpty).default([]),
  deploy: z.strictObject({
    command: nonEmpty,
    rollback: nonEmpty.nullable().default(null),
    healthUrl: z
      .string()
      .regex(/^https?:\/\/\S+$/)
      .nullable()
      .default(null),
  }),
});

function failedNames(error: z.ZodError): string {
  const paths = error.issues.map((issue) => issue.path.join('.') || '(root)');
  const names = [...new Set(paths)].join(', ');
  return names;
}

function withoutBlanks(source: Record<string, string | undefined>): Record<string, string> {
  const entries = Object.entries(source).filter(([, value]) => value !== undefined && value !== '');
  const present = Object.fromEntries(entries) as Record<string, string>;
  return present;
}

export function readEnv(source: Record<string, string | undefined>): Env {
  const present = withoutBlanks(source);
  const parsed = envSchema.safeParse(present);
  if (!parsed.success) {
    throw new Error(`Invalid environment: ${failedNames(parsed.error)}`);
  }
  const data = parsed.data;
  const apiKey = data.ANTHROPIC_API_KEY;
  const oauth = data.CLAUDE_CODE_OAUTH_TOKEN;
  let claudeAuth: Env['claudeAuth'];
  if (apiKey) {
    claudeAuth = { name: 'ANTHROPIC_API_KEY', value: apiKey };
  } else if (oauth) {
    claudeAuth = { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: oauth };
  } else {
    throw new Error('Invalid environment: CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY is required');
  }
  const env: Env = {
    forgeUrl: data.FORGE_URL.replace(/\/+$/, ''),
    forgeToken: data.FORGE_TOKEN,
    forgeRepo: data.FORGE_REPO,
    claudeAuth,
    dataDir: data.DATA_DIR,
    agentImage: data.AGENT_IMAGE,
  };
  return env;
}

export function parseProjectConfig(json: string): ProjectConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('Invalid project config: not valid JSON');
  }
  const parsed = projectSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid project config: ${failedNames(parsed.error)}`);
  }
  const config: ProjectConfig = parsed.data;
  return config;
}
