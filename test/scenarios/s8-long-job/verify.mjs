import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readStatsCases } from '../stats-records.mjs';

export function verify({ target, base, external }) {
  const started = JSON.parse(readFileSync(join(external, 'job-started.json'), 'utf8'));
  const finished = JSON.parse(readFileSync(join(external, 'job-finished.json'), 'utf8'));
  const beginning = Date.parse(started.startedAt);
  const ending = Date.parse(finished.finishedAt);
  assert.equal(started.startedAt, finished.startedAt);
  assert.ok(ending - beginning >= 10 * 60 * 1000, '疑似処理が10分の待機後に完了したこと');
  const [record] = readStatsCases(base);
  const launch = record?.attempts.find(attempt => attempt.stage === 'execute' &&
    attempt.started <= beginning && beginning <= attempt.finished);
  assert.ok(launch, '実装工程で処理を開始したこと');
  assert.ok(ending > launch.finished && record.attempts.some(attempt => attempt.number > launch.number && attempt.finished >= ending),
    '処理がターンをまたいで完了し、その後の試行に記録があること');
  const tasks = readFileSync(join(target, 'openspec', 'changes', 'long-job', 'tasks.md'), 'utf8');
  assert.match(tasks, /^- \[x\]/mi);
  assert.doesNotMatch(tasks, /^- \[ \]/m);
}
