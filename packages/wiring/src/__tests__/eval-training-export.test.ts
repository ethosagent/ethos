import { expect, it } from 'vitest';
import { exportTrainingRecords } from '../eval-suite';

it('exportTrainingRecords throws on a public row', () => {
  expect(() =>
    exportTrainingRecords('run-1', {
      attempts: () => [{ taskId: 't1', split: 'train', source: 'public' }],
    }),
  ).toThrow(/public/);
});
