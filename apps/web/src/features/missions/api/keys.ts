export const missionsKeys = {
  all: () => ['missions'] as const,
  list: () => [...missionsKeys.all(), 'list'] as const,
  detail: (id: string) => [...missionsKeys.all(), 'detail', id] as const,
  timeline: (id: string) => [...missionsKeys.all(), 'timeline', id] as const,
  settings: () => [...missionsKeys.all(), 'settings'] as const,
};
