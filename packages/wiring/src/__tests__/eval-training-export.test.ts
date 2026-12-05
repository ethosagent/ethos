import { expect, it } from 'vitest';
import { exportTrainingRecords } from '../eval-suite';

it('exportTrainingRecords throws on a public row', () => {
  expect(() =>
    exportTrainingRecords('run-1', {
      attempts: () => [{ taskId: 't1', split: 'train', source: 'public' }],
    }),
  ).toThrow(/public/);
});

it('exportTrainingRecords exports only the train rows of a mixed train+heldout run (D8.3)', () => {
  const rows = exportTrainingRecords('run-1', {
    attempts: () => [
      { taskId: 'engineer/a/train1', split: 'train', source: 'authored' },
      { taskId: 'engineer/a/held1', split: 'heldout', source: 'authored' },
      { taskId: 'engineer/a/train2', split: 'train', source: 'authored' },
    ],
  });
  expect(rows.map((r) => r.taskId)).toEqual(['engineer/a/train1', 'engineer/a/train2']);
});

it('exportTrainingRecords fails closed on an unknown split', () => {
  expect(() =>
    exportTrainingRecords('run-1', {
      attempts: () => [{ taskId: 't1', split: 'mystery', source: 'authored' }],
    }),
  ).toThrow(/unknown split/);
});
