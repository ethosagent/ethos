export const missionsKeys = {
  all: () => ['missions'] as const,
  list: () => [...missionsKeys.all(), 'list'] as const,
  detail: (id: string) => [...missionsKeys.all(), 'detail', id] as const,
  timeline: (id: string) => [...missionsKeys.all(), 'timeline', id] as const,
  live: (id: string) => [...missionsKeys.all(), 'live', id] as const,
  reports: (personalityId: string) => [...missionsKeys.all(), 'reports', personalityId] as const,
  questions: (id: string) => [...missionsKeys.all(), 'questions', id] as const,
  settings: () => [...missionsKeys.all(), 'settings'] as const,
};
