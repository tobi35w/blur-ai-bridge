export const DEFAULT_AGENTROUTER_MODEL = 'gpt-6.1-sol'

export function buildAgentRouterRequest({
  model = DEFAULT_AGENTROUTER_MODEL,
  messages,
  options = {},
  stream = false,
  responseFormat,
  seed,
}) {
  const resolved = typeof model === 'string' && model.trim() ? model.trim() : DEFAULT_AGENTROUTER_MODEL
  const requestedTokens = Number(options.num_predict)
  const tokens = Number.isFinite(requestedTokens) && requestedTokens > 0
    ? Math.floor(requestedTokens)
    : 220
  const reasoning = resolved === DEFAULT_AGENTROUTER_MODEL || resolved.startsWith(`${DEFAULT_AGENTROUTER_MODEL}-`)
  const effort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(options.reasoning_effort)
    ? options.reasoning_effort
    : 'low'
  // GPT-6.1 Sol shares its completion budget with private reasoning. Its
  // reasoning modes do not accept temperature, top_p, or Groq-only fields.
  const allowance = { low: 768, medium: 2048, high: 4096, xhigh: 8192, max: 16384 }[effort]
  return {
    model: resolved,
    messages,
    ...(reasoning
      ? { reasoning_effort: effort, max_completion_tokens: Math.min(128000, tokens + allowance) }
      : { temperature: options.temperature ?? 0.7, top_p: options.top_p ?? 0.9, max_tokens: tokens }),
    stream,
    ...(responseFormat && !stream ? { response_format: responseFormat } : {}),
    ...(!reasoning && Number.isInteger(seed) ? { seed } : {}),
  }
}
