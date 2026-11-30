import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { caseId } from './replay.mjs';

export function readStatsCases(data, id) {
  const names = readdirSync(data, { withFileTypes: true }).filter(entry => entry.isDirectory() && caseId.test(entry.name) &&
    (id === undefined || entry.name === id)).map(entry => entry.name).sort();
  return names.map(name => {
    const directory = join(data, name);
    const unreadable = [];
    const read = (file, parse = JSON.parse) => {
      try { return parse(readFileSync(join(directory, file), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') unreadable.push(file); return null; }
    };
    const state = read('state.json') ?? {};
    const events = read('events.jsonl', text => text.split(/\r?\n/).flatMap((line, index) => {
      if (!line.trim()) return [];
      try { return [JSON.parse(line)]; }
      catch { unreadable.push('events.jsonl:' + (index + 1)); return []; }
    })) ?? [];
    const metrics = new Map((Array.isArray(state.metrics) ? state.metrics : [])
      .filter(metric => Number.isSafeInteger(metric?.attempt)).map(metric => [metric.attempt, metric]));
    const folders = new Map(readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^attempt-\d+$/.test(entry.name)).map(entry => [Number(entry.name.slice(8)), entry.name]));
    const starts = new Map(events.filter(event => event?.type === 'started' && Number.isSafeInteger(event.detail?.attempt))
      .map(event => [event.detail.attempt, event]));
    const attempts = [...new Set([...folders.keys(), ...metrics.keys(), ...starts.keys()])]
      .filter(number => Number.isSafeInteger(number) && number > 0).sort((a, b) => a - b).map(number => {
        const folder = folders.get(number);
        const metric = (folder && read(join(folder, 'metrics.json'))) || metrics.get(number) || {};
        const result = folder ? read(join(folder, 'result.json')) : null;
        const start = starts.get(number);
        return { number, metric, result, stage: metric.stage ?? start?.detail.stage ?? '不明',
          started: Date.parse(metric.startedAt ?? start?.time), finished: Date.parse(metric.finishedAt) };
      });
    return { id: name, state, events: events.filter(event => event && typeof event.type === 'string'), attempts, unreadable };
  });
}
