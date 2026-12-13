import type { ModelCatalogEntry } from './model-catalog-entry';

/** The second half of `MODEL_CATALOG` (model-catalog.ts): Gemini, Groq,
 *  DeepSeek, Ollama, Mistral, Together, Fireworks, Codex and xAI rows, in
 *  catalog order, after FRONTIER_MODEL_ROWS (model-catalog-rows-frontier.ts). */
export const MORE_MODEL_ROWS: ModelCatalogEntry[] = [
  // Gemini — source: https://aistudio.google.com/docs/models (the redirect
  // target of ai.google.dev/gemini-api/docs/models), its /docs/deprecations
  // page and the per-model pages for the three Gemini 4 rows (re-verified
  // 2026-12-05). gemini-4-hydrogen is the page's pick for new projects.
  // Removed: gemini-2.5-pro and gemini-2.5-flash (shut down 2026-12-01; requests
  // auto-route), gemini-3.7-flash and gemini-3.5-flash (no longer offered;
  // requests auto-route to 3.8 / 3.6 Flash). gemini-2.5-flash-lite stays legacy,
  // served until further notice to accounts that already used it.
  {
    providerId: 'gemini',
    modelId: 'gemini-4-hydrogen',
    label: 'fast, balanced',
    contextWindow: 1_048_576,
    default: true,
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-4-carbon',
    label: 'most capable',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-4-neon',
    label: 'capable, faster',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-3.5-flash-lite',
    label: 'cheapest, fast',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-3.8-flash',
    label: 'prior gen',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-3.6-flash',
    label: 'prior gen',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-3.1-pro-preview',
    label: 'prior gen',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-3.1-flash-lite',
    label: 'cheap, fast, deprecated — retires 2027-05-07',
    contextWindow: 1_048_576,
    retiresOn: '2027-05-07',
  },
  {
    providerId: 'gemini',
    modelId: 'gemini-2.5-flash-lite',
    label: 'legacy, existing users only',
    contextWindow: 1_048_576,
  },
  // Groq — source: https://console.groq.com/docs/models and /docs/deprecations
  // (re-verified 2026-12-05; unchanged since 2026-09-28). `llama-3.1-8b-instant` and `llama-3.3-70b-versatile`
  // are gone: the deprecations page gives both a 2026-08-16 shutdown for free and
  // developer-tier usage (replacements openai/gpt-oss-20b and openai/gpt-oss-120b);
  // only enterprise committed-spend contracts keep them.
  {
    providerId: 'groq',
    modelId: 'openai/gpt-oss-120b',
    label: 'GPT-OSS 120B, open weights',
    contextWindow: 131_072,
    default: true,
  },
  {
    providerId: 'groq',
    modelId: 'openai/gpt-oss-20b',
    label: 'GPT-OSS 20B, fastest, cheapest',
    contextWindow: 131_072,
  },
  {
    providerId: 'groq',
    modelId: 'qwen/qwen3.8-27b',
    label: 'Qwen 3.8 27B, preview',
    contextWindow: 131_072,
  },
  // DeepSeek — source: https://api-docs.deepseek.com/quick_start/pricing
  // (re-verified 2026-12-05; unchanged since 2026-09-28). The page gives both models a "1M" context; read
  // literally as 1,000,000. `deepseek-chat` and `deepseek-reasoner` were
  // retired 2026-07-24 (https://api-docs.deepseek.com/updates/).
  {
    providerId: 'deepseek',
    modelId: 'deepseek-flash',
    label: 'V4.1 Flash, fast, cheap',
    contextWindow: 1_000_000,
    default: true,
  },
  {
    providerId: 'deepseek',
    modelId: 'deepseek-v4-pro',
    label: 'V4 Pro, most capable',
    contextWindow: 1_000_000,
  },
  // Ollama — static fallbacks; the live /api/tags list wins when reachable.
  // contextWindow values are conservative ARCHITECTURE maxima; the Lane 0
  // resolution caps catalog values for local runtimes at ARCH_WINDOW_CAP_TOKENS
  // (32,768, local-models.ts) because the SERVED window is whatever num_ctx
  // Ollama allocated — the /api/ps probe reports the truth, and these rows are
  // only the fallback behind it. `deepseek-v4-flash` is gone: ollama.com says it
  // was retired 2026-08-27. Every remaining tag's library page re-checked
  // 2026-12-05 (still listed, no retirement notice).
  {
    providerId: 'ollama',
    modelId: 'qwen3.8:27b',
    label: '27B, vision',
    contextWindow: 262_144,
    default: true,
  },
  {
    providerId: 'ollama',
    modelId: 'gpt-oss:20b',
    label: '20B, open weights',
    contextWindow: 131_072,
  },
  {
    providerId: 'ollama',
    modelId: 'gpt-oss:120b',
    label: '120B, open weights',
    contextWindow: 131_072,
  },
  {
    providerId: 'ollama',
    modelId: 'llama4:scout',
    label: 'Llama 4 Scout',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'ollama',
    modelId: 'llama3.2',
    label: '3B, small, fast',
    // Llama 3.2 (1B/3B) supports a 128k context window. Kept realistic so the
    // small local option clears the Phase 1d 16k agentic-tool-use floor (a
    // silently-tiny Ollama num_ctx still fails loudly at provider init).
    contextWindow: 131_072,
  },
  { providerId: 'ollama', modelId: 'mistral', label: '7B', contextWindow: 32_768 },
  { providerId: 'ollama', modelId: 'qwen3', label: '8B, hybrid reasoning', contextWindow: 40_960 },
  { providerId: 'ollama', modelId: 'gemma3', label: '4B, multimodal', contextWindow: 131_072 },
  { providerId: 'ollama', modelId: 'phi4', label: '14B', contextWindow: 16_384 },
  {
    providerId: 'ollama',
    modelId: 'deepseek-r1',
    label: 'reasoning, distilled',
    contextWindow: 131_072,
  },
  { providerId: 'ollama', modelId: 'llama3.3', label: '70B', contextWindow: 131_072 },
  // Mistral — direct API. baseUrl: https://api.mistral.ai/v1
  // Set `baseUrl` in ~/.ethos/config.yaml; OpenAICompatProvider handles the
  // rest. Source: https://docs.mistral.ai/getting-started/models/models_overview/
  // and the per-model pages (re-verified 2026-12-05). `mistral-large-4-0` is the
  // default because its page names the id; whether `mistral-large-latest`
  // resolves to it is not documented, so that alias keeps its old window.
  // `mistral-small-latest` is Small 4 and `ministral-8b-latest` is Ministral 3
  // 8B (each listed as an alias on its model page, 256K context). Medium 3.5
  // (`mistral-medium-3-5`, `mistral-medium-latest`) retires 2027-04-30 and
  // Codestral 25.08 (`codestral-latest`) retires 2026-12-31, per the
  // deprecated-models table.
  {
    providerId: 'mistral',
    modelId: 'mistral-large-4-0',
    label: 'Large 4, most capable',
    contextWindow: 1_000_000,
    default: true,
  },
  {
    providerId: 'mistral',
    modelId: 'mistral-large-latest',
    label: 'latest Large alias',
    contextWindow: 128_000,
  },
  {
    providerId: 'mistral',
    modelId: 'mistral-small-latest',
    label: 'Small 4, cheapest, fast',
    contextWindow: 256_000,
  },
  {
    providerId: 'mistral',
    modelId: 'ministral-8b-latest',
    label: 'Ministral 3 8B, compact',
    contextWindow: 256_000,
  },
  {
    providerId: 'mistral',
    modelId: 'mistral-medium-latest',
    label: 'Medium 3.5, deprecated — retires 2027-04-30',
    contextWindow: 256_000,
    retiresOn: '2027-04-30',
  },
  {
    providerId: 'mistral',
    modelId: 'mistral-medium-3-5',
    label: 'Medium 3.5, deprecated — retires 2027-04-30',
    contextWindow: 256_000,
    retiresOn: '2027-04-30',
  },
  {
    providerId: 'mistral',
    modelId: 'codestral-latest',
    label: 'code-specialized, deprecated — retires 2026-12-31',
    contextWindow: 32_000,
    retiresOn: '2026-12-31',
  },
  // Together AI — direct API. baseUrl: https://api.together.xyz/v1
  // Model IDs are namespaced (`vendor/model-name`) and required verbatim.
  // Source: https://docs.together.ai/docs/serverless-models and
  // docs.together.ai/docs/deprecations (re-verified 2026-12-05).
  // `meta-llama/Llama-3.3-70B-Instruct-Turbo` (the old default) was removed
  // 2026-10-22; `openai/gpt-oss-120b` and `DeepSeek-V4-Pro-0813` are removed
  // 2026-12-09.
  {
    providerId: 'together',
    modelId: 'moonshotai/Kimi-K3',
    label: 'Kimi K3',
    contextWindow: 1_048_576,
    default: true,
  },
  {
    providerId: 'together',
    modelId: 'moonshotai/Kimi-K3.1-Pro',
    label: 'Kimi K3.1 Pro',
    contextWindow: 1_048_576,
  },
  {
    providerId: 'together',
    modelId: 'Qwen/Qwen4-Max',
    label: 'Qwen 4 Max',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'together',
    modelId: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
    label: 'DeepSeek V4.1 Flash 1017',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'together',
    modelId: 'deepseek-ai/DeepSeek-V4.1-Flash',
    label: 'DeepSeek V4.1 Flash',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'together',
    modelId: 'zai-org/GLM-5.3-Flash',
    label: 'GLM-5.3 Flash',
    contextWindow: 1_048_575,
  },
  {
    providerId: 'together',
    modelId: 'Qwen/Qwen3.7-Plus',
    label: 'Qwen 3.7 Plus',
    contextWindow: 1_000_000,
  },
  {
    providerId: 'together',
    modelId: 'openai/gpt-oss-120b',
    label: 'GPT-OSS 120B, deprecated — retires 2026-12-09',
    contextWindow: 131_072,
    retiresOn: '2026-12-09',
  },
  {
    providerId: 'together',
    modelId: 'deepseek-ai/DeepSeek-V4-Pro-0813',
    label: 'DeepSeek V4 Pro, deprecated — retires 2026-12-09',
    contextWindow: 1_048_576,
    retiresOn: '2026-12-09',
  },
  // Fireworks AI — direct API. baseUrl: https://api.fireworks.ai/inference/v1
  // The `accounts/fireworks/models/` prefix is canonical and required.
  {
    providerId: 'fireworks',
    modelId: 'accounts/fireworks/models/llama-v3p3-70b-instruct',
    label: 'Llama 3.3 70B',
    // 131,072 per fireworks.ai/models/fireworks/llama-v3p3-70b-instruct (2026-09-28).
    contextWindow: 131_072,
    default: true,
  },
  {
    providerId: 'fireworks',
    modelId: 'accounts/fireworks/models/qwen2p5-72b-instruct',
    label: 'Qwen 2.5 72B',
    contextWindow: 32_768,
  },
  {
    providerId: 'fireworks',
    modelId: 'accounts/fireworks/models/deepseek-v3',
    label: 'DeepSeek V3',
    contextWindow: 128_000,
  },
  {
    providerId: 'fireworks',
    modelId: 'accounts/fireworks/models/firefunction-v2',
    label: 'FireFunction v2',
    contextWindow: 8_192,
  },
  // Codex (ChatGPT OAuth transport) — source: https://learn.chatgpt.com/docs/models
  // (the redirect target of developers.openai.com/codex/models, re-verified
  // 2026-12-05). The page recommends six models and uses gpt-6.2-sol in its
  // config example. gpt-5.6-sol and gpt-5.6-terra left the Codex picker for
  // most users on 2026-12-02, and from 2026-12-23 an affected thread's next
  // message switches to gpt-6.2-sol / gpt-6.1-terra. gpt-5.5 retired from
  // Codex on 2026-10-14 and is gone. gpt-6.3-astra added 2026-12-13 (rolling
  // out in Codex per learn.chatgpt.com/docs/whats-new/gpt-63-astra); that page
  // names no plans, and Codex's default window is 272K, raisable to 872K via
  // model_context_window — the row keeps the family's nominal 1.05M like its
  // siblings.
  {
    providerId: 'codex',
    modelId: 'gpt-6.3-astra',
    label: 'most capable',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'codex',
    modelId: 'gpt-6.2-astra',
    label: 'prior gen, most capable',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'codex',
    modelId: 'gpt-6.2-sol',
    label: 'everyday coding',
    contextWindow: 1_050_000,
    default: true,
  },
  {
    providerId: 'codex',
    modelId: 'gpt-6.1-sol',
    label: 'complex work, lower cost',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'codex',
    modelId: 'gpt-6.1-terra',
    label: 'fast, efficient',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'codex',
    modelId: 'gpt-6-luna',
    label: 'fast, focused tasks',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'codex',
    modelId: 'gpt-6-astra',
    label: 'reasoning and computer use',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'codex',
    modelId: 'gpt-6-sol',
    label: 'prior gen',
    contextWindow: 1_050_000,
  },
  {
    providerId: 'codex',
    modelId: 'gpt-5.6-sol',
    label: 'prior gen, deprecated — retires 2026-12-23',
    contextWindow: 1_050_000,
    retiresOn: '2026-12-23',
  },
  {
    providerId: 'codex',
    modelId: 'gpt-5.6-terra',
    label: 'prior gen, deprecated — retires 2026-12-23',
    contextWindow: 1_050_000,
    retiresOn: '2026-12-23',
  },
  {
    providerId: 'codex',
    modelId: 'gpt-5.6-luna',
    label: 'prior gen, fast',
    contextWindow: 1_050_000,
  },
  // xAI Grok — direct API. baseUrl: https://api.x.ai/v1
  // No sampling `profile` on any of these rows, deliberately: whether Grok
  // accepts `temperature`, `top_p` and `seed` is unverified against a live
  // endpoint (xai-grok-provider open question 2), and `applySamplingDefaults`
  // would put a catalog profile's values on the wire on every turn. Add a
  // profile only once that probe passes.
  // Source: https://docs.x.ai/docs/models (now docs.grok.com/docs/models,
  // re-verified 2026-12-05). `grok-build-0.1` is gone: the release notes say it
  // reached end of life on 2026-11-19 and is no longer served.
  {
    providerId: 'xai',
    modelId: 'grok-4.7',
    label: 'most capable',
    contextWindow: 500_000,
    default: true,
  },
  { providerId: 'xai', modelId: 'grok-4.6', label: 'prior gen', contextWindow: 500_000 },
  { providerId: 'xai', modelId: 'grok-4.5', label: 'prior gen', contextWindow: 500_000 },
  {
    providerId: 'xai',
    modelId: 'grok-4.3',
    label: 'long context, cheaper',
    contextWindow: 1_000_000,
  },
];
