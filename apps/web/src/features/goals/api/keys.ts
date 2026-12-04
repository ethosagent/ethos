export const goalsKeys = {
  all: () => ['goals'] as const,
  list: () => [...goalsKeys.all(), 'list'] as const,
  detail: (id: string) => [...goalsKeys.all(), 'detail', id] as const,
  settings: () => [...goalsKeys.all(), 'settings'] as const,
  metrics: (days: number) => [...goalsKeys.all(), 'metrics', days] as const,
};
