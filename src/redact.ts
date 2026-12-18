const LINE_LIMIT = 400;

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
