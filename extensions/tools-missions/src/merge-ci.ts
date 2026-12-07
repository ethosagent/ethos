import { github, type PrNetSeams } from './pr';
import { asRecord } from './shared';

/** What CI says about one commit: the answer of the `ciOf` port (`git_merge`). */
export type CiState = 'green' | 'red' | 'pending' | 'none';

/** Pages read per list before the answer is "not green" (100 items a page, so 1000 runs). */
export const MAX_CI_PAGES = 10;
const PASSING = ['success', 'neutral', 'skipped'];

/**
 * Every item of a GitHub list endpoint (`total_count` plus an array under `key`), or `null` when a
 * page fails, the shape is wrong, a page is empty before the total is reached, or the total needs
 * more than `MAX_CI_PAGES` pages. A `null` is never a pass.
 */
async function pages(
  net: PrNetSeams | undefined,
  token: string,
  path: string,
  key: string,
  query: string,
): Promise<unknown[] | null> {
  const all: unknown[] = [];
  for (let page = 1; page <= MAX_CI_PAGES; page++) {
    const res = await github(net, token, 'GET', `${path}?per_page=100&${query}page=${page}`);
    if (res === null || res.status !== 200) return null;
    const rec = asRecord(res.json);
    const items = rec[key];
    if (typeof rec.total_count !== 'number' || !Array.isArray(items)) return null;
    all.push(...items);
    if (all.length >= rec.total_count) return all;
    if (items.length === 0) return null;
  }
  return null;
}

/**
 * True when the commit's combined status passes, its latest check runs and every check suite are
 * completed and passing, and at least one signal is a `success` (skipped and neutral alone are not
 * enough, and neither is silence). Enforcer of the `ci_not_green` guarantee in merge.ts; pinned by
 * pr-merge-gates.test.ts.
 */
export async function ciGreen(
  net: PrNetSeams | undefined,
  token: string,
  repo: string,
  sha: string,
): Promise<boolean> {
  const status = await github(net, token, 'GET', `/repos/${repo}/commits/${sha}/status`);
  if (status === null || status.status !== 200) return false;
  const statusRec = asRecord(status.json);
  const statusTotal = statusRec.total_count;
  if (typeof statusTotal !== 'number') return false;
  if (statusTotal > 0 && statusRec.state !== 'success') return false;
  const runs = await pages(
    net,
    token,
    `/repos/${repo}/commits/${sha}/check-runs`,
    'check_runs',
    'filter=latest&',
  );
  const suites = await pages(
    net,
    token,
    `/repos/${repo}/commits/${sha}/check-suites`,
    'check_suites',
    '',
  );
  if (runs === null || suites === null) return false;
  const passing = (item: unknown): boolean => {
    const r = asRecord(item);
    return r.status === 'completed' && PASSING.includes(String(r.conclusion));
  };
  if (!runs.every(passing) || !suites.every(passing)) return false;
  return statusTotal > 0 || runs.some((r) => asRecord(r).conclusion === 'success');
}
