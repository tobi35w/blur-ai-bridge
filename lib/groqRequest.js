// Provider-specific compatibility stays behind the server boundary.
// Account /models inspection on 2026-10-18: the legacy Llama ID was absent and
// completions returned 404. GPT-OSS 120B is available with JSON and streaming.
export const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';

export function resolveGroqModel(model, env = process.env) {
  const requested = typeof model === 'string' && model.trim() ? model.trim() : DEFAULT_GROQ_MODEL;
  if (requested === 'llama-3.3-70b-versatile' && env.GROQ_DISABLE_RETIRED_MODEL_FALLBACK !== 'true') {
    return env.GROQ_MODEL_FALLBACK || DEFAULT_GROQ_MODEL;
  }
  return requested;
}

export function buildGroqRequest({ model, messages, options = {}, stream = false, responseFormat, seed }, env = process.env) {
  const resolved = resolveGroqModel(model, env);
  const requestedTokens = Number(options.num_predict);
  const tokens = Number.isFinite(requestedTokens) && requestedTokens > 0 ? Math.floor(requestedTokens) : 220;
  const reasoning = resolved === 'openai/gpt-oss-120b' || resolved === 'openai/gpt-oss-20b';
  const effort = ['low', 'medium', 'high'].includes(options.reasoning_effort) ? options.reasoning_effort : 'low';
  const reasoningBudget = { low: 512, medium: 1024, high: 2048 }[effort];
  return {
    model: resolved, messages,
    temperature: options.temperature ?? 0.7, top_p: options.top_p ?? 0.9,
    // GPT-OSS counts private reasoning against its completion budget. Reserve a
    // bounded allowance so short chat/JSON requests still have space for an answer.
    max_tokens: reasoning ? Math.min(8192, tokens + reasoningBudget) : tokens,
    ...(reasoning ? { reasoning_effort: effort, include_reasoning: false } : {}),
    stream,
    ...(responseFormat && !stream ? { response_format: responseFormat } : {}),
    ...(Number.isInteger(seed) ? { seed } : {}),
  };
}
