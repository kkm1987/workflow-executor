import rules from './classify.json' with { type: 'json' };

const patterns = Object.entries(rules).flatMap(([category, expressions]) =>
  expressions.map(expression => [category, new RegExp(expression, 'iu')]));

export function reportText(value) {
  return typeof value === 'string'
    ? value.replace(/\b(?:Bearer\s+|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '[認証情報]')
      .replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_[\w-]{16,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[認証情報]')
    : '';
}

export function normalizeCause(value) {
  return reportText(value).normalize('NFKC')
    .replace(/\b\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?)?/gi, ' ')
    .replace(/\b\d\d:\d\d(?::\d\d(?:\.\d+)?)?\b/g, ' ')
    .replace(/(?:["'`](?:[a-z]:[\\/]|\/|\.\.?[\\/])[^"'`\r\n]+["'`]|(?:\b[a-z]:[\\/]|\\\\|(?<!\w)\/|\b[\w.@-]+[\\/])[^\s"',;、。)]+)/gi, ' ')
    .replace(/\b(?:0x[\da-f]+|\d+(?:[.,]\d+)?)\b/gi, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

export function classify(value) {
  if (typeof value === 'string') for (const [category, pattern] of patterns) {
    const match = pattern.exec(value);
    if (match) return { category, cause: normalizeCause(match[0]) };
  }
  return { category: '未分類', cause: normalizeCause(value) };
}
