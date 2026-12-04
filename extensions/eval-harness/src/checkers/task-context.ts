import type { LoadedTask } from '../suite/loader';
import type { CheckerContext } from './types';

/**
 * The `CheckerContext` for grading `task`: its digest-pinned `env.image` and
 * the `env.memoryMb` / `env.cpu` the checker sandbox turns into D10 ceilings
 * (`checkerRunOptions`). One builder, so `SuiteRunner` and the validity gate
 * grade with the same image and limits.
 */
export function taskCheckerContext(
  task: LoadedTask,
  fields: Omit<CheckerContext, 'image' | 'memoryMb' | 'cpu'>,
): CheckerContext {
  return {
    ...fields,
    image: task.manifest.env.image,
    memoryMb: task.manifest.env.memoryMb,
    cpu: task.manifest.env.cpu,
  };
}
