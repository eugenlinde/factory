const PLACEHOLDER = /\{\{(\w+)\}\}/g;

export function fillPrompt(template: string, values: Record<string, string>): string {
  const filled = template.replace(PLACEHOLDER, (_match, name: string) => {
    const value = values[name];
    if (value === undefined) {
      throw new Error(`Missing prompt value: ${name}`);
    }
    return value;
  });
  return filled;
}

export function fence(label: string, text: string): string {
  const safe = text.replaceAll('</', '<\\/');
  const block = `<${label}>\n${safe}\n</${label}>`;
  return block;
}

export function bullets(items: string[]): string {
  const lines = items.map((item) => `- ${item.replaceAll('\n', ' ')}`);
  const list = lines.length === 0 ? '(none)' : lines.join('\n');
  return list;
}
