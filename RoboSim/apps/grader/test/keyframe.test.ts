import { readFileSync } from 'node:fs';
import { HeadlessRun, grade, traceDigest, type GradeJob, type GradeResult } from '@robosim/sim-runtime';
import { describe, expect, it } from 'vitest';
import { GOLDEN_FIXTURES, firstDifference } from '../src/golden.js';
import { parseGradeJob } from '../src/job.js';

const read = (filename: string): unknown =>
  JSON.parse(readFileSync(new URL(`../golden/${filename}`, import.meta.url), 'utf8'));

function gradeWithCheckpoints(job: GradeJob, end: number, restore: boolean): GradeResult {
  const { log } = job;
  const targets = [...new Set([Math.min(1000, Math.floor(end / 3)), Math.floor(end / 2), end - 1])]
    .filter((slice) => slice > 0)
    .sort((a, b) => a - b);
  const captured: number[] = [];
  const result = grade(job, (run) => {
    const sim = run.scenario.circuit.sim;
    const target = targets[captured.length];
    if (target === undefined || sim.slice < Math.min(target, end - 1) || !sim.canSnapshot()) return undefined;
    const state = sim.snapshotState();
    if (sim.slice >= end) return undefined;
    captured.push(sim.slice);
    if (!restore) return undefined;
    const fresh = new HeadlessRun({ project: log.project, firmware: log.firmware }, log.seed, log.entries);
    fresh.scenario.circuit.sim.restoreState(state);
    fresh.logger.restoreCursor(run.logger.cursor);
    expect(fresh.scenario.circuit.sim.snapshot()).toEqual(sim.snapshot());
    return fresh;
  });
  expect(captured.length, 'checkpoint path, not replay fallback').toBeGreaterThan(0);
  return result;
}

describe.each(GOLDEN_FIXTURES)('FR-SIM-17 golden checkpoint: $name', ({ name }) => {
  it('restores a fresh run without changing the committed trace or outcome', async () => {
    const job = parseGradeJob(read(`${name}.job.json`));
    const expected = read(`${name}.result.json`) as GradeResult;
    const digest = await traceDigest(grade(job).trace);
    const restored = gradeWithCheckpoints(job, expected.endSlice, true);
    expect(firstDifference(expected, restored)).toBeNull();
    expect(await traceDigest(restored.trace)).toBe(digest);
    expect(await traceDigest(gradeWithCheckpoints(job, expected.endSlice, false).trace)).toBe(digest);
  });
});

it('US-SIM-13 verifies fork metadata without changing replay', async () => {
  const input = parseGradeJob(read('blink.job.json'));
  const fork = parseGradeJob({
    ...input,
    log: { ...input.log, forkOf: { slice: 100, parentEndSlice: 800 } },
  });
  expect(await traceDigest(grade(input).trace)).toBe(await traceDigest(grade(fork).trace));
  expect(() =>
    parseGradeJob({ ...input, log: { ...input.log, forkOf: { slice: 800, parentEndSlice: 100 } } }),
  ).toThrow();
});
