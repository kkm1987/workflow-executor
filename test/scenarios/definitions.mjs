import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { validateUnexpected } from './client.mjs';

const folder = new URL('./', import.meta.url);
const relativePath = path => typeof path === 'string' && !/[\\:\0]/.test(path) &&
  path.split('/').every(part => part && part !== '.' && part !== '..');

export function scenarioDefinitions() {
  const raw = new Map(readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(entry => {
    const url = new URL(entry.name + '/scenario.json', folder);
    return existsSync(url) ? [[entry.name, JSON.parse(readFileSync(url, 'utf8'))]] : [];
  }));
  return [...raw].flatMap(([name, value]) => {
    const { variants, extends: parent, ...own } = value;
    const inherited = parent ? raw.get(parent) : undefined;
    if (parent && (!inherited || inherited.variants || inherited.extends)) throw new Error('継承するシナリオが不正です');
    const base = { ...inherited, ...own };
    if (!variants) return [{ name, ...base }];
    return Object.entries(variants).map(([variant, options]) => {
      const { items = [], client = [], thresholds, pushPolicy, ...overrides } = options;
      const definition = structuredClone({ ...base, ...overrides });
      definition.items.push(...items);
      definition.client.push(...client);
      Object.assign(definition.thresholds, thresholds);
      if (pushPolicy) definition.delegation.repo.git.push[0].policy = pushPolicy;
      return { name: variant === 'default' ? name : name + '-' + variant, ...definition };
    });
  });
}

export function validateDefinition({ name, tag, allowedPaths, preserve, thresholds, budget,
  onUnexpected = {}, inject, restart, continueChanges, verify }) {
  validateUnexpected(onUnexpected);
  if (inject && (!Number.isSafeInteger(inject.atAttempt) || inject.atAttempt < 1 ||
      !Number.isFinite(inject.recoverAfterMs ?? 60_000) || (inject.recoverAfterMs ?? 60_000) <= 0)) {
    throw new Error(`${name}: 利用枠の注入条件が不正です`);
  }
  if (restart && (!Number.isSafeInteger(restart.afterExecute) || restart.afterExecute < 1 || continueChanges)) {
    throw new Error(`${name}: 再起動の条件が不正です`);
  }
  if (!/^scenario\/[a-z0-9-]+$/.test(tag)) throw new Error(`${name}: タグの指定が不正です`);
  if (verify !== undefined && !/^[a-z0-9-]+$/.test(verify)) throw new Error(`${name}: 独立検査の指定が不正です`);
  if (!Array.isArray(allowedPaths) || !allowedPaths.length ||
      allowedPaths.some(path => !relativePath(path) || !/[^*?/]/.test(path) || /(^|\/)\.git(\/|$)/i.test(path)) ||
      !Array.isArray(preserve) || !preserve.length ||
      preserve.some(path => !relativePath(path) || /[*?]/.test(path))) {
    throw new Error(`${name}: 検証するパスの指定が不正です`);
  }
  if (!thresholds || typeof thresholds !== 'object' || Array.isArray(thresholds) ||
      Object.entries(thresholds).some(([key, value]) => key === 'utilization'
        ? !Number.isFinite(value) || value < 0 || value > 1
        : !Number.isSafeInteger(value) || value < 0)) {
    throw new Error(`${name}: 閾値が不正です`);
  }
  if (!['primary', 'secondary'].every(key => Number.isFinite(budget?.[key]) && budget[key] >= 0 && budget[key] <= 100)) {
    throw new Error(`${name}: 利用枠の予算が不正です`);
  }
}
