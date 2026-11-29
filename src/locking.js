import { randomUUID } from 'node:crypto';
import { mkdirSync, openSync, closeSync, writeFileSync, readFileSync, unlinkSync, existsSync, readdirSync, realpathSync, statSync, renameSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';

const pause = new Int32Array(new SharedArrayBuffer(4));
const owner = () => ({ token: randomUUID(), pid: process.pid, startedAt: new Date().toISOString() });
const validOwner = value => typeof value?.token === 'string' && value.token.length > 0 && Number.isInteger(value.pid) && value.pid > 0 && Number.isFinite(Date.parse(value.startedAt));
const readOwner = path => {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (!validOwner(value)) throw new Error();
    return value;
  } catch { throw new Error(`ロック記録が不正です。所有者・子プロセス・差分を確認してください: ${path}`); }
};
function removeOwned(path, token) {
  if (readOwner(path).token !== token) throw new Error(`ロック所有者が変わりました: ${path}`);
  unlinkSync(path);
}
function createOwner(path, value) {
  const fd = openSync(path, 'wx');
  try { writeFileSync(fd, JSON.stringify(value)); }
  catch (error) { closeSync(fd); unlinkSync(path); throw error; }
  closeSync(fd);
}

export function withSharedLock(base, action) {
  mkdirSync(base, { recursive: true });
  const path = join(base, 'shared-update.lock');
  const value = owner();
  const deadline = performance.now() + 5000;
  while (true) {
    try { createOwner(path, value); break; }
    catch (error) {
      // Windowsでは削除処理中のファイルへの排他作成もEPERMになる。
      const openDenied = process.platform === 'win32' && error.code === 'EPERM' && error.syscall === 'open';
      if (error.code !== 'EEXIST' && !openDenied) throw error;
      // 作成直後の所有者記録の書き込み中も、取得せず上限まで待つ。
      if (performance.now() >= deadline) {
        if (existsSync(path)) readOwner(path);
        else if (openDenied) throw new Error(`共有更新ロックへの書き込みが拒否されました (open wx, ${error.code}): ${path}`, { cause: error });
        throw new Error(`共有更新ロックを5秒以内に取得できませんでした: ${path}`);
      }
      Atomics.wait(pause, 0, 0, 10);
    }
  }
  try { return action(); }
  finally { removeOwned(path, value.token); }
}

export function atomicWrite(path, text) {
  const temporary = `${path}.${randomUUID()}.new`;
  try {
    writeFileSync(temporary, text);
    const deadline = performance.now() + 1000;
    while (true) {
      try { renameSync(temporary, path); break; }
      catch (error) {
        // Windowsで一時的に保持された置換先は、元ファイルを残したまま再試行する。
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || performance.now() >= deadline) throw error;
        Atomics.wait(pause, 0, 0, 20);
      }
    }
  }
  finally { if (existsSync(temporary)) unlinkSync(temporary); }
}

export function canonicalDirectory(path) {
  const actual = realpathSync(resolve(path));
  if (!statSync(actual).isDirectory()) throw new Error(`予約対象はディレクトリが必要です: ${path}`);
  return process.platform === 'win32' ? actual.toLowerCase() : actual;
}
export function containsDirectory(parent, child) {
  const suffix = relative(parent, child);
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`);
}
export function overlaps(a, b) {
  return containsDirectory(a, b) || containsDirectory(b, a);
}
export function reserve(base, select) {
  return withSharedLock(base, () => {
    if (existsSync(join(base, 'executor.lock'))) throw new Error('旧executor.lockが残っています。全実行器・子プロセスを停止しdocs/operations.mdの復旧手順を確認してください');
    const { id, paths } = select();
    if (typeof id !== 'string' || !id || !Array.isArray(paths) || !paths.length) throw new Error('予約対象が不正です');
    const directories = [...new Set(paths.map(canonicalDirectory))];
    const folder = join(base, 'reservations');
    mkdirSync(folder, { recursive: true });
    const value = { ...owner(), id, paths: directories };
    const path = join(folder, `${value.token}.json`);
    const ensureAvailable = (next, own = null) => {
      for (const name of readdirSync(folder)) {
        const record = join(folder, name);
        if (record === own) continue;
        const other = readOwner(record);
        if (typeof other.id !== 'string' || !Array.isArray(other.paths) || !other.paths.length || other.paths.some(value => typeof value !== 'string')) throw new Error(`予約記録が不正です: ${record}`);
        const targets = other.paths.map(canonicalDirectory);
        if (other.id === next.id || next.paths.some(a => targets.some(b => overlaps(a, b)))) throw new Error(`別の操作と予約対象が競合しています: ${other.id} (PID ${other.pid})`);
      }
    };
    ensureAvailable(value);
    createOwner(path, value);
    const release = () => withSharedLock(base, () => removeOwned(path, value.token));
    const update = selectNext => withSharedLock(base, () => {
      if (readOwner(path).token !== value.token) throw new Error(`ロック所有者が変わりました: ${path}`);
      const { id, paths } = selectNext(value);
      const next = { ...value, id, paths: [...new Set(paths.map(canonicalDirectory))] };
      ensureAvailable(next, path);
      atomicWrite(path, JSON.stringify(next));
      Object.assign(value, next);
    });
    release.extend = paths => update(value => ({ id: value.id, paths: [...value.paths, ...paths] }));
    release.transfer = reservation => update(() => reservation);
    return release;
  });
}
