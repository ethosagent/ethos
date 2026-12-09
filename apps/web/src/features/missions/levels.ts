// The level pickers (Settings ceiling, charter editor) share one rule: a level above the release
// ceiling is shown but cannot be chosen. The ceiling comes from the server (`maxAvailableLevel` of
// `missions.settings`, the charter check's `MAX_AVAILABLE_LEVEL`); the server refuses such a charter
// as `level_unavailable` whatever this page does, so this only keeps the owner from trying.

export const UNAVAILABLE_LEVEL_TEXT = 'not available in this release';

export interface LevelChoice {
  level: number;
  label: string;
  means: string;
}

/** The Settings ceiling's `Select` options: a level above the ceiling is listed and `disabled`. */
export function levelSelectOptions(
  levels: readonly LevelChoice[],
  maxAvailableLevel: number | undefined,
): Array<{ value: number; label: string; disabled: boolean }> {
  return levels.map((l) => {
    const o = levelOption(l, maxAvailableLevel);
    return { value: o.value, label: o.label, disabled: !o.available };
  });
}

export function levelOption(
  l: LevelChoice,
  maxAvailableLevel: number | undefined,
): { value: number; label: string; available: boolean } {
  const available = maxAvailableLevel === undefined || l.level <= maxAvailableLevel;
  const text = `${l.label}. ${l.means}`;
  return {
    value: l.level,
    label: available ? text : `${text} (${UNAVAILABLE_LEVEL_TEXT})`,
    available,
  };
}
