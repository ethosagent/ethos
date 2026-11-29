/**
 * The table key for any form a Claude id takes in this repo: dated snapshots
 * (`claude-sonnet-4-5-20250929`), `-latest`, Bedrock (`us.anthropic.…-v1:0`,
 * `global.anthropic.…-v1`), Vertex (`…@20250805`), OpenRouter's dotted
 * versions (`anthropic/claude-opus-4.8`, same rewrite as `normalizeClaudeVersion`
 * in packages/pricing/src/table.ts) and a `[1m]` context suffix. Matched
 * EXACTLY after that, never by substring, so `claude-opus-4` cannot swallow
 * `claude-opus-4-8`.
 */
export function normalizeClaudeModelId(model: string): string | null {
  const lower = model.toLowerCase();
  const at = lower.indexOf('claude-');
  if (at < 0) return null;
  return lower
    .slice(at)
    .replace(/(\d)\.(\d)/g, '$1-$2')
    .replace(/\[[^\]]*\]$/, '')
    .replace(/@.*$/, '')
    .replace(/-v\d+(?::\d+)?$/, '')
    .replace(/-latest$/, '')
    .replace(/-\d{8}$/, '');
}
