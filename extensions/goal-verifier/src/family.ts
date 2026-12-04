export type ModelFamily =
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'xai'
  | 'meta'
  | 'mistral'
  | 'alibaba'
  | 'deepseek'
  | 'cohere'
  | 'unknown'
  | (string & {});

export interface JudgeCandidate {
  alias: string;
  providerEntryId: string;
  providerType: string;
  modelId: string;
}

// Bedrock cross-region prefix, then Bedrock vendor prefix. Applied in that order.
const BEDROCK_REGION = /^(?:us-gov|us|eu|apac|global)\./;
const BEDROCK_VENDOR = /^(?:anthropic|meta|mistral|cohere)\./;

/**
 * Lowercase and drop transport decoration so only the model name remains:
 * a Bedrock region/vendor prefix (`us.anthropic.`), then any route prefix
 * up to the last slash (`openai/`, `models/`, `meta-llama/`).
 */
function normalizeModelId(modelId: string): string {
  let id = modelId.trim().toLowerCase();
  id = id.replace(BEDROCK_REGION, '').replace(BEDROCK_VENDOR, '');
  const slash = id.lastIndexOf('/');
  return slash >= 0 ? id.slice(slash + 1) : id;
}

// Order is irrelevant: the patterns are disjoint. `o\d` (not `o*`) keeps olmo/orca unknown.
const ID_TABLE: ReadonlyArray<readonly [RegExp, ModelFamily]> = [
  [/^claude/, 'anthropic'],
  [/^(?:gpt|o\d|chatgpt|codex)/, 'openai'],
  [/^(?:gemini|gemma)/, 'google'],
  [/^grok/, 'xai'],
  [/^llama/, 'meta'],
  [/^(?:mistral|mixtral|codestral)/, 'mistral'],
  [/^qwen/, 'alibaba'],
  [/^deepseek/, 'deepseek'],
  [/^command/, 'cohere'],
];

const PROVIDER_TABLE: Readonly<Record<string, ModelFamily>> = {
  anthropic: 'anthropic',
  openai: 'openai',
  gemini: 'google',
  google: 'google',
  xai: 'xai',
  mistral: 'mistral',
  cohere: 'cohere',
  deepseek: 'deepseek',
};

/**
 * Resolution order (D7):
 *  1. `overrides[alias]` when `alias` is given and present
 *  2. the normalised model id against the table (so Claude on Bedrock is `anthropic`)
 *  3. providerType, only for the first-party providers in PROVIDER_TABLE
 *  4. `unknown`
 */
export function modelFamily(
  modelId: string,
  providerType: string,
  overrides?: Readonly<Record<string, string>>,
  alias?: string,
): ModelFamily {
  if (alias !== undefined && overrides && Object.hasOwn(overrides, alias)) {
    const o = overrides[alias];
    if (o) return o;
  }
  const id = normalizeModelId(modelId);
  for (const [re, family] of ID_TABLE) if (re.test(id)) return family;
  const byProvider = Object.hasOwn(PROVIDER_TABLE, providerType.toLowerCase())
    ? PROVIDER_TABLE[providerType.toLowerCase()]
    : undefined;
  return byProvider ?? 'unknown';
}

export type JudgePick =
  | { pick: JudgeCandidate & { family: ModelFamily } }
  | { pick: null; reason: 'no_candidate' | 'all_same_family' | 'only_unknown' };

/**
 * First candidate, in order, whose family is neither a worker family nor `unknown`.
 * When none qualifies: `no_candidate` (empty list); `all_same_family` if at least
 * one candidate had a known worker family (the actionable cause: add another
 * provider); otherwise `only_unknown` (every candidate unclassifiable: add a
 * `goals.verifier.families.<alias>` override).
 */
export function pickCrossFamilyJudge(
  workerFamilies: ReadonlySet<ModelFamily>,
  candidates: readonly JudgeCandidate[],
  overrides?: Readonly<Record<string, string>>,
): JudgePick {
  if (candidates.length === 0) return { pick: null, reason: 'no_candidate' };
  let sawSameFamily = false;
  for (const c of candidates) {
    const family = modelFamily(c.modelId, c.providerType, overrides, c.alias);
    if (family === 'unknown') continue;
    if (workerFamilies.has(family)) {
      sawSameFamily = true;
      continue;
    }
    return { pick: { ...c, family } };
  }
  return { pick: null, reason: sawSameFamily ? 'all_same_family' : 'only_unknown' };
}
