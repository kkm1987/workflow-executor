import { readFileSync } from 'node:fs';

export const items = JSON.parse(readFileSync(new URL('./items.json', import.meta.url), 'utf8'));

export function coverage(definitions) {
  const known = new Set(items.map(item => item.id));
  const declared = new Set(definitions.flatMap(definition => definition.items));
  for (const id of declared) {
    if (!known.has(id)) throw new Error(`不明な検証項目: ${id}`);
  }
  const unverified = items.filter(item => !declared.has(item.id)).map(item => item.id);
  return { total: items.length, unverifiedCount: unverified.length, unverified };
}
