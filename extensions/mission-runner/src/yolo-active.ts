import type { Constitution, MissionMode } from '@ethosagent/types';

/** YOLO is on only when the mission's mode is `yolo` AND the constitution's `missions.allowYolo` is true. */
export const yoloActive = (mode: MissionMode, constitution: Constitution): boolean =>
  mode === 'yolo' && constitution.missions?.allowYolo === true;
