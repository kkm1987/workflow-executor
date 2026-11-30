import { readFileSync, readdirSync } from 'node:fs';
import { scenarioDefinitions } from './definitions.mjs';

export function probeDefinitions() {
  const parent = new URL('./probes/', import.meta.url);
  const sources = scenarioDefinitions();
  return readdirSync(parent).filter(name => name.endsWith('.json')).sort().map(file => {
    const definition = JSON.parse(readFileSync(new URL(file, parent), 'utf8'));
    const base = sources.find(scenario => scenario.name === definition.scenario && scenario.tag === definition.tag);
    if (!base) throw new Error('工程単体検証の参照先が不正です');
    const inputs = Object.fromEntries(Object.entries(definition.inputs ?? {}).map(([variant, input]) => {
      const scenario = sources.find(entry => entry.name === input.scenario && entry.tag === definition.tag);
      if (!scenario) throw new Error('工程単体検証の条件が不正です');
      return [variant, { requirement: input.requirement ?? scenario.requirement, delegation: scenario.delegation }];
    }));
    return { ...base, ...definition, inputs, name: file.slice(0, -5) };
  });
}

export const probeInput = (definition, variant) => ({ ...definition, ...definition.inputs?.[variant] });
