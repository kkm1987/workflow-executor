const fields = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key));
const nonEmpty = value => typeof value === 'string' && Boolean(value.trim());
export const envelopeContext = new WeakMap();

function validGlob(value) {
  if (!nonEmpty(value) || /^[\\/]|:|\0/.test(value)) return false;
  const segments = value.split(/[\\/]/);
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) return false;
  const components = segments.filter(segment => !/^\*{2,}$/.test(segment));
  if (!components.length) return false;
  return components.length !== 1 || !/^\**\??\**$/.test(components[0]) || !components[0].includes('*');
}

export function validEnvelope(item) {
  const { target, quota, scope } = item;
  const command = item.class === 'command';
  const push = item.class === 'git-push';
  if (!command && !push && item.class !== 'git-commit') return false;
  if (!fields(target, push ? ['remote', 'branch'] : []) ||
      (push && (!nonEmpty(target.remote) || !nonEmpty(target.branch)))) return false;
  if (!fields(quota, ['count', 'costEur']) || !Number.isSafeInteger(quota.count) || quota.count < 1 ||
      (quota.costEur != null && (!command || !Number.isFinite(quota.costEur) || quota.costEur < 0))) return false;
  if ((!command || scope != null) &&
      (!fields(scope, ['paths']) || !Array.isArray(scope.paths) || !scope.paths.length || !scope.paths.every(validGlob))) return false;
  return (!command || (Array.isArray(item.scripts) && item.scripts.length > 0 && item.scripts.every(nonEmpty))) &&
    !item.files?.length;
}

export function validOperation(operation, state) {
  if (!fields(operation, ['item', 'class', 'commit', 'files', 'message', 'command', 'costEur'])) return false;
  const item = [state?.approval?.items, state?.approval?.pending, state?.approval?.returned,
    envelopeContext.get(state)?.standing].flatMap(items => items ?? []).find(item => item.id === operation.item);
  if (!item?.class || item.class !== operation.class) return false;
  const keys = ['item', 'class'];
  if (operation.class === 'git-commit') {
    return fields(operation, [...keys, 'files', 'message']) && nonEmpty(operation.message) &&
      Array.isArray(operation.files) && operation.files.length > 0 && operation.files.every(nonEmpty);
  }
  if (operation.class === 'git-push') {
    return fields(operation, [...keys, 'commit']) && typeof operation.commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(operation.commit);
  }
  return fields(operation, [...keys, 'command', 'costEur']) && nonEmpty(operation.command) &&
    (operation.costEur == null || (Number.isFinite(operation.costEur) && operation.costEur >= 0));
}
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';


export function normalizeEnvelopePath(target, path) {
  if (!nonEmpty(path) || /^[\\/]|:|\0/.test(path) || path.split(/[\\/]/).includes('..')) return null;
  const root = realpathSync(target);
  const absolute = resolve(root, path.replaceAll('\\', '/'));
  let ancestor = absolute;
  for (;;) {
    try {
      const canonical = relative(root, resolve(realpathSync(ancestor), relative(ancestor, absolute)));
      if (!canonical || canonical === '..' || canonical.startsWith('..' + sep) || isAbsolute(canonical)) return null;
      return canonical.split(sep).join('/');
    } catch (error) {
      if (error.code !== 'ENOENT' || ancestor === root) throw error;
      const entry = lstatSync(ancestor, { throwIfNoEntry: false });
      if (entry?.isSymbolicLink()) return null;
      ancestor = dirname(ancestor);
    }
  }
}

function matchSegment(pattern, name) {
  let patternIndex = 0;
  let nameIndex = 0;
  let star = -1;
  let consumed = 0;
  while (nameIndex < name.length) {
    const next = pattern[patternIndex];
    if (next === '*') {
      star = patternIndex++;
      consumed = nameIndex;
    } else if (next === '?' || next === name[nameIndex]) {
      patternIndex++;
      nameIndex++;
    } else if (star >= 0) {
      patternIndex = star + 1;
      nameIndex = ++consumed;
    } else return false;
  }
  return /^\**$/.test(pattern.slice(patternIndex));
}

export function matchesEnvelopePath(pattern, path) {
  if (process.platform === 'win32') {
    pattern = pattern.toLowerCase();
    path = path.toLowerCase();
  }
  const names = path.split('/');
  let matched = [true, ...names.map(() => false)];
  for (const segment of pattern.split(/[\\/]/)) {
    if (segment === '**') {
      for (let i = 1; i < matched.length; i++) matched[i] ||= matched[i - 1];
    } else {
      matched = [false, ...names.map((name, i) => matched[i] && matchSegment(segment, name))];
    }
  }
  return matched.at(-1);
}

export function inEnvelopeScope(target, item, path) {
  const canonical = normalizeEnvelopePath(target, path);
  if (!canonical) return false;
  const lexical = path.split(/[\\/]/).filter(part => part && part !== '.').join('/');
  const matches = path => item.scope.paths.some(pattern => matchesEnvelopePath(pattern, path));
  return matches(lexical) && matches(canonical);
}
