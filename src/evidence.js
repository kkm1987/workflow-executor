import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';

export async function snapshot(target, path, pathspec = [], gitSnapshot) {
  const git = args => execFileSync('git', ['-C', target, ...args, '--', ...pathspec], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const names = new Set(git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean));
  const files = Object.create(null);
  for (const name of names) {
    const file = join(target, name);
    let stat;
    try { stat = lstatSync(file); } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const hash = createHash('sha256');
    if (stat.isSymbolicLink()) hash.update(readlinkSync(file));
    else if (stat.isFile()) {
      for await (const chunk of createReadStream(file)) hash.update(chunk);
    } else continue;
    files[name] = hash.digest('hex');
  }
  const result = {
    capturedAt: new Date().toISOString(),
    status: git(['status', '--porcelain=v1', '--untracked-files=all']),
    diff: git(['diff', '--binary']),
    stagedDiff: git(['diff', '--cached', '--binary']),
    files,
    ...(gitSnapshot ? { git: gitSnapshot } : {}),
  };
  writeFileSync(path, JSON.stringify(result, null, 2));
  return result;
}

export function changedFiles(before, after) {
  return [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])]
    .filter(name => before.files[name] !== after.files[name]);
}

const slash = value => value.replace(/\\+/g, '/');
const readCommand = /^(?:cat|head|tail|less|more|Get-Content|Select-String|rg|grep|sed\s+-n)(?:\s|$)/i;

export function staleFileSummary(entries) {
  const attempts = entries.map(({ log, changedFiles = [], openspec }) => {
    const prompt = slash(readFileSync(join(dirname(log), 'prompt.txt'), 'utf8'));
    const raw = readFileSync(log, 'utf8');
    const items = raw.split('\n').flatMap(line => {
      try {
        const { type, item } = JSON.parse(line);
        return type === 'item.completed' && item ? [item] : [];
      } catch { return []; }
    });
    const changed = [
      ...changedFiles.map(file => [slash(file), slash(file)]),
      ...(openspec?.changedFiles ?? []).map(file => [slash(join(openspec.root, file)), slash(file)]),
    ];
    return { changed, items, text: prompt + '\n' + slash(raw) };
  });
  const stale = new Map();
  for (const { changed, items } of attempts) {
    const changedHere = new Set(changed.map(([display]) => display));
    for (const [display, file] of changed) stale.set(display, file);
    for (const [display, file] of stale) {
      let lastEdit = -1;
      let lastRead = -1;
      for (const [index, item] of items.entries()) {
        if (item.type === 'file_change' && item.changes?.some(change => {
          const path = slash(change.path);
          return path === file || path.endsWith('/' + file);
        })) lastEdit = index;
        if (item.type === 'command_execution' && item.exit_code === 0 && item.status !== 'declined') {
          const command = item.action_command ?? item.command ?? '';
          if ((item.action_type === 'read' || readCommand.test(command.trim()) && !/[><;|&]/.test(command)) &&
              slash(command).includes(file)) lastRead = index;
        }
      }
      if (lastRead > lastEdit && (!changedHere.has(display) || lastEdit !== -1)) stale.delete(display);
    }
  }
  const directories = new Map();
  let count = 0;
  for (const [display, file] of stale) {
    if (!attempts.some(attempt => attempt.text.includes(file))) continue;
    const dir = posix.dirname(display);
    if (!directories.has(dir)) directories.set(dir, []);
    directories.get(dir).push(display);
    count++;
  }
  const lines = [...directories].flatMap(([dir, files]) => files.length >= 3 ? [`${dir}/（${files.length}件）`] : files);
  return { lines, count };
}
