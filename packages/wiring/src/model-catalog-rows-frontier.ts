import type { ModelCatalogEntry } from './model-catalog-entry';

/** The first half of `MODEL_CATALOG` (model-catalog.ts): Anthropic, OpenAI,
 *  OpenRouter and Azure rows, in catalog order. model-catalog-rows-more.ts
 *  holds the rest; the catalog concatenates the two in this order. */
export const FRONTIER_MODEL_ROWS: ModelCatalogEntry[] = [
  // Anthropic — source: Anthropic's model reference (models overview and the
  // deprecations page, re-verified 2026-12-05):
  // https://platform.claude.com/docs/en/models/overview and
  // https://platform.claude.com/docs/en/about-claude/model-deprecations.
  // `claude-opus-5-5` is the default because the overview says to start with it
  // for most workloads; Fable 5.2 is the documented step up for demanding work.
  // `claude-sonnet-4-5-20250929` is gone (retired 2026-11-30 on the Claude API);
  // `claude-opus-4-5-20251101` retires 2027-01-22.
  // `contextWindow` and `profile.maxOutputTokens` are the documented context
  // window and max output per model. The live source is the Models API:
  // `GET /v1/models/{id}` → `max_input_tokens` / `max_tokens`. Wiring threads
  // the cap to `AnthropicProvider` as `max_tokens` (`createLLMFromRegistry` and
  // the rotation pool in packages/wiring/src/index.ts, pinned by
  // __tests__/anthropic-output-cap-catalog.test.ts); `models.anthropic/<id>.
  // maxOutputTokens` in ~/.ethos/config.yaml still wins (`mergeModelProfile`
  // in model-catalog.ts). Every Anthropic row carries a cap (the same test
  // checks each one); a model the catalog does not list sends
  // `DEFAULT_MAX_OUTPUT_TOKENS` (8096, extensions/llm-anthropic/src/index.ts).
  // The provider always streams, so a 128K `max_tokens` never meets the SDK's
  // non-streaming timeout guard.
  // Provider-keyed: the OpenRouter and Azure Claude rows below carry no cap.
  {
    providerId: 'anthropic',
    modelId: 'claude-fable-5-2',
    label: 'most capable',
    contextWindow: 1_000_000,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-opus-5-5',
    label: 'recommended for most work',
    contextWindow: 1_000_000,
    default: true,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-5-5',
    label: 'fast, balanced',
    contextWindow: 1_000_000,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-haiku-5-5',
    label: 'cheapest, fast',
    contextWindow: 1_000_000,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-fable-5-1',
    label: 'prior gen',
    contextWindow: 1_000_000,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-5',
    label: 'prior gen',
    contextWindow: 1_000_000,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-haiku-4-5',
    label: 'prior gen, cheap',
    contextWindow: 200_000,
    profile: { maxOutputTokens: 64_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-opus-5',
    label: 'prior gen',
    contextWindow: 1_000_000,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-fable-5',
    label: 'prior gen',
    contextWindow: 1_000_000,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-opus-4-8',
    label: 'prior gen',
    contextWindow: 1_000_000,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-opus-4-7',
    label: 'prior gen',
    contextWindow: 1_000_000,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-opus-4-6',
    label: 'prior gen',
    contextWindow: 1_000_000,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-6',
    label: 'prior gen',
    contextWindow: 1_000_000,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-mythos-5-2',
    label: 'verified organizations only',
    contextWindow: 1_000_000,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-mythos-5-1',
    label: 'verified organizations only, prior gen',
    contextWindow: 1_000_000,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-mythos-5',
    label: 'verified organizations only, prior gen',
    contextWindow: 1_000_000,
    profile: { maxOutputTokens: 128_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-haiku-4-5-20251001',
    label: 'dated snapshot of claude-haiku-4-5',
    contextWindow: 200_000,
    profile: { maxOutputTokens: 64_000 },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-opus-4-5-20251101',
    label: 'prior gen, deprecated — retires 2027-01-22',
    contextWindow: 200_000,
    profile: { maxOutputTokens: 64_000 },
    retiresOn: '2027-01-22',
  },
  // OpenAI — source: https://developers.openai.com/api/docs/models and
  // /api/docs/deprecations (re-verified 2026-12-05; gpt-6.3-astra added
  // 2026-12-13 from the models page: 1.05M context, 128K max output, $8/$40).
  // The page says to start with Astra; the default stays on the balanced Sol
  // tier (gpt-6.2-sol), as it was for gpt-6-sol. gpt-5.3-codex retires
  // 2027-04-01 (deprecations page, notice 2026-10-01); no other row here is
  // deprecated on the API.
  {
    providerId: 'openai',
    modelId: 'gpt-6.3-astra',
    label: 'top reasoning',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'openai',
    modelId: 'gpt-6.2-astra',
    label: 'prior gen, top reasoning',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'openai',
    modelId: 'gpt-6.2-sol',
    label: 'flagship, everyday',
    contextWindow: 1_050_000,
    default: true,
  },
  {
    providerId: 'openai',
    modelId: 'gpt-6.1-terra',
    label: 'fast, efficient',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'openai',
    modelId: 'gpt-6-luna',
    label: 'fast, cheap',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'openai',
    modelId: 'gpt-6.1-sol',
    label: 'prior gen, balanced',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'openai',
    modelId: 'gpt-6-astra',
    label: 'prior gen, top reasoning',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'openai',
    modelId: 'gpt-6-sol',
    label: 'prior gen, balanced',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'openai',
    modelId: 'gpt-5.6-sol',
    label: 'prior gen, complex work',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'openai',
    modelId: 'gpt-5.6-terra',
    label: 'prior gen, balanced',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'openai',
    modelId: 'gpt-5.6-luna',
    label: 'prior gen, fast',
    contextWindow: 1_050_000,
  },
  { providerId: 'openai', modelId: 'gpt-5.5', label: 'prior gen', contextWindow: 1_050_000 },
  { providerId: 'openai', modelId: 'gpt-5.4', label: 'prior gen', contextWindow: 1_050_000 },
  {
    providerId: 'openai',
    modelId: 'gpt-5.4-mini',
    label: 'prior gen, compact',
    contextWindow: 400_000,
  },
  {
    providerId: 'openai',
    modelId: 'gpt-5.3-codex',
    label: 'prior gen, code-specialized, deprecated — retires 2027-04-01',
    contextWindow: 400_000,
    retiresOn: '2027-04-01',
  },
  // OpenRouter top picks — ids and `context_length` from
  // https://openrouter.ai/api/v1/models (re-verified 2026-12-05; no row here
  // carries an `expiration_date`). OpenRouter writes Claude 4.6+ versions with
  // a dot (`anthropic/claude-opus-5.5`). `google/gemini-2.5-pro` is gone from
  // the API (it carried a 2026-10-20 expiration_date).
  {
    providerId: 'openrouter',
    modelId: 'anthropic/claude-sonnet-5.5',
    label: 'Claude Sonnet',
    contextWindow: 1_000_000,
    default: true,
  },
  {
    providerId: 'openrouter',
    modelId: 'anthropic/claude-opus-5.5',
    label: 'Claude Opus 5.5',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'openrouter',
    modelId: 'anthropic/claude-fable-5.2',
    label: 'Claude Fable 5.2',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'openrouter',
    modelId: 'anthropic/claude-haiku-5.5',
    label: 'Claude Haiku 5.5',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'openrouter',
    modelId: 'anthropic/claude-sonnet-5',
    label: 'Claude Sonnet 5, prior gen',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'openrouter',
    modelId: 'anthropic/claude-opus-5',
    label: 'Claude Opus 5, prior gen',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'openrouter',
    modelId: 'openai/gpt-6.2-sol',
    label: 'GPT-6.2 Sol',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'openrouter',
    modelId: 'openai/gpt-6.2-astra',
    label: 'GPT-6.2 Astra',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'openrouter',
    modelId: 'openai/gpt-6-sol',
    label: 'GPT-6 Sol',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'openrouter',
    modelId: 'openai/gpt-5.6-terra',
    label: 'GPT-5.6 Terra',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'openrouter',
    modelId: 'openai/gpt-6-astra',
    label: 'GPT-6 Astra',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'openrouter',
    modelId: 'google/gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'openrouter',
    modelId: 'google/gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'openrouter',
    modelId: 'google/gemini-3.8-flash',
    label: 'Gemini 3.8 Flash',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'openrouter',
    modelId: 'deepseek/deepseek-v4.1-flash-1017',
    label: 'DeepSeek V4.1 Flash 1017, cheapest',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'openrouter',
    modelId: 'deepseek/deepseek-v4.1-flash',
    label: 'DeepSeek V4.1 Flash',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'openrouter',
    modelId: 'deepseek/deepseek-v4-flash-0731',
    label: 'DeepSeek V4 Flash',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'openrouter',
    modelId: 'deepseek/deepseek-v4-pro-0813',
    label: 'DeepSeek V4 Pro',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'openrouter',
    modelId: 'qwen/qwen3.8-27b',
    label: 'Qwen 3.8 27B',
    contextWindow: 1_024_000,
  },
  {
    providerId: 'openrouter',
    modelId: 'qwen/qwen3.8-max-0902',
    label: 'Qwen 3.8 Max',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'openrouter',
    modelId: 'meta-llama/llama-4-maverick',
    label: 'Llama 4 Maverick',
    contextWindow: 524_288,
  },
  {
    providerId: 'openrouter',
    modelId: 'openai/gpt-oss-120b',
    label: 'GPT-OSS 120B, open weights',
    contextWindow: 131_072,
  },
  {
    providerId: 'openrouter',
    modelId: 'moonshotai/kimi-k2.6',
    label: 'Kimi K2.6',
    contextWindow: 262_144,
  },
  // Azure AI Foundry — source: https://ai.azure.com/catalog/models
  // The `modelId` is the deployment name in Azure. By convention Azure admins
  // name a deployment after the base model. If yours uses a custom name
  // (e.g. `prod-chat-v2`), pick any entry here and edit `model:` in
  // ~/.ethos/config.yaml. Context windows are nominal; verify per-deployment.
  // Re-verified 2026-12-05 against Microsoft Learn: "Foundry Models sold by
  // Azure" (OpenAI + DeepSeek rows) and "Claude models in Microsoft Foundry"
  // (Claude rows). The Claude rows are ones that page lists as Hosted on Azure,
  // except Opus 4.6 and Sonnet 4.6, which are Hosted on Anthropic only.
  {
    providerId: 'azure',
    modelId: 'gpt-6.2-astra',
    label: 'top reasoning',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'azure',
    modelId: 'gpt-6.2-sol',
    label: 'flagship, everyday',
    contextWindow: 1_050_000,
    default: true,
  },
  {
    providerId: 'azure',
    modelId: 'gpt-6.1-terra',
    label: 'fast, efficient',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'azure',
    modelId: 'gpt-6-luna',
    label: 'fast, cheap',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'azure',
    modelId: 'gpt-6.1-sol',
    label: 'prior gen, balanced',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'azure',
    modelId: 'gpt-6-astra',
    label: 'prior gen, top reasoning',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'azure',
    modelId: 'gpt-6-sol',
    label: 'prior gen, balanced',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'azure',
    modelId: 'gpt-5.6-sol',
    label: 'prior gen, complex work',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'azure',
    modelId: 'gpt-5.6-terra',
    label: 'prior gen, balanced',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'azure',
    modelId: 'gpt-5.6-luna',
    label: 'prior gen, fast',
    contextWindow: 1_050_000,
  },
  { providerId: 'azure', modelId: 'gpt-5.5', label: 'prior gen', contextWindow: 1_050_000 },
  { providerId: 'azure', modelId: 'gpt-5.4', label: 'prior gen', contextWindow: 1_050_000 },
  {
    providerId: 'azure',
    modelId: 'gpt-5.4-mini',
    label: 'prior gen, compact',
    contextWindow: 400_000,
  },
  {
    providerId: 'azure',
    modelId: 'gpt-5.3-codex',
    label: 'prior gen, code-specialized',
    contextWindow: 400_000,
  },
  {
    providerId: 'azure',
    modelId: 'claude-opus-5-5',
    label: 'Claude Opus 5.5 on Azure',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'azure',
    modelId: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5 on Azure',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'azure',
    modelId: 'claude-haiku-5-5',
    label: 'Claude Haiku 5.5 on Azure',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'azure',
    modelId: 'claude-sonnet-5',
    label: 'Claude Sonnet 5 on Azure, prior gen',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'azure',
    modelId: 'claude-haiku-4-5',
    label: 'Claude Haiku 4.5 on Azure, prior gen',
    contextWindow: 200_000,
  },
  {
    providerId: 'azure',
    modelId: 'claude-opus-4-6',
    label: 'Claude Opus 4.6, hosted on Anthropic, prior gen',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'azure',
    modelId: 'claude-sonnet-4-6',
    label: 'Claude Sonnet 4.6, hosted on Anthropic, prior gen',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'azure',
    modelId: 'DeepSeek-V4-Pro',
    label: 'reasoning MoE',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'azure',
    modelId: 'DeepSeek-V4-Flash',
    label: 'fast reasoning MoE',
    contextWindow: 1_000_000,
  },
];
