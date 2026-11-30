export const sandboxesKeys = {
  all: () => ['sandboxes'] as const,
  list: () => [...sandboxesKeys.all(), 'list'] as const,
  detail: (key: string) => [...sandboxesKeys.all(), 'detail', key] as const,
  health: () => [...sandboxesKeys.all(), 'health'] as const,
};
