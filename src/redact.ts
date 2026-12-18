const LINE_LIMIT = 400;
const ESCAPE_SEQUENCE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-_])?/g;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function redact(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length > 0) {
      result = result.split(secret).join('[redacted]');
    }
  }
  return result;
}

export function clip(text: string): string {
  const clipped = text.length > LINE_LIMIT ? `${text.slice(0, LINE_LIMIT)}...` : text;
  return clipped;
}

export function oneLine(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  const clipped = clip(collapsed);
  return clipped;
}

export function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'unexpected failure';
  return message;
}

export function printable(text: string): string {
  const unescaped = text.replace(ESCAPE_SEQUENCE, '');
  const clean = unescaped.replace(CONTROL, '');
  return clean;
}
