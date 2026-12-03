'use strict';
/**
 * Agent model wiring (geo-orchestrator/model)
 * ============================================================================
 * Resolves an OpenAI-compatible provider (reusing the geo-sdk llm/provider
 * registry) and installs it as the @openai/agents default model provider.
 *
 * The gateway speaks the Chat Completions protocol, so the OpenAIProvider is
 * configured with `useResponses: false`; no Responses API / Vercel AI SDK
 * adapter is involved.
 * ============================================================================
 */

const { OpenAIProvider, setDefaultModelProvider } = require('@openai/agents');
const { PROVIDERS, modelOf } = require('@tengence/geo-sdk/llm/providers');

/**
 * Resolve a provider's runtime model config from the environment.
 * @param {string} providerKey provider registry key (e.g. 'deepseek', 'zhipu')
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{providerKey:string,label:string,apiKey:string,model:string,
 *   baseUrl:string,maxTokens:number,temperature:number,timeoutMs:number}}
 */
function resolveModelConfig(providerKey = 'deepseek', env = process.env) {
  const provider = PROVIDERS[providerKey];
  if (!provider) {
    throw new Error(`unknown provider: ${providerKey} (known: ${Object.keys(PROVIDERS).join(', ')})`);
  }
  const apiKey = env[provider.envKey];
  if (!apiKey) {
    throw new Error(`missing ${provider.envKey} for provider "${providerKey}"`);
  }
  const model = modelOf(provider, env);
  if (!model) {
    throw new Error(`provider "${providerKey}" has no model configured`);
  }
  return {
    providerKey: provider.key,
    label: provider.label,
    apiKey,
    model,
    baseUrl: provider.baseUrl,
    maxTokens: provider.maxTokens || 2048,
    temperature: provider.temperature != null ? provider.temperature : 0.2,
    timeoutMs: provider.timeoutMs || 120000,
    // OpenAI-compatible extra body fields (e.g. enable_thinking for qwen); these
    // are spread onto the Chat Completions request by the SDK's providerData slot.
    providerData: provider.providerData || undefined,
  };
}

/**
 * Build the OpenAI-compatible provider and register it as the SDK default.
 * @param {ReturnType<typeof resolveModelConfig>} config
 * @returns {{modelName:string, modelSettings:object}}
 */
function setupModelProvider(config) {
  const provider = new OpenAIProvider({
    apiKey: config.apiKey,
    baseURL: config.baseUrl,
    // Chat Completions, not the Responses API — domestic OpenAI-compatible gateways
    // do not implement Responses-only features (previousResponseId, conversationId…).
    useResponses: false,
  });
  setDefaultModelProvider(provider);
  return {
    modelName: config.model,
    modelSettings: {
      temperature: config.temperature,
      maxTokens: config.maxTokens,
      timeoutMs: config.timeoutMs,
      ...(config.providerData ? { providerData: config.providerData } : {}),
    },
  };
}

module.exports = { resolveModelConfig, setupModelProvider };
