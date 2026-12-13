import { buildAgentRouterRequest, DEFAULT_AGENTROUTER_MODEL } from './agentRouterRequest.js'
import { buildGroqRequest, DEFAULT_GROQ_MODEL, resolveGroqModel } from './groqRequest.js'
import { createCodexCliTransport } from './codexCliTransport.js'
import { createCodexAppServer } from './codexAppServer.js'

// Select once on the server. Dormant provider credentials are never sent to the
// active provider, and provider errors never silently switch models.
export function createModelProvider({ env = process.env, fetchImpl = globalThis.fetch, defaultOptions = {}, runCli } = {}) {
  const name = env.MODEL_PROVIDER?.trim().toLowerCase() || 'agentrouter'
  if (!['agentrouter', 'groq'].includes(name)) throw new Error(`Unsupported MODEL_PROVIDER: ${name}`)
  const prefix = name === 'agentrouter' ? 'AGENTROUTER' : 'GROQ'
  const keyName = `${prefix}_API_KEY`
  const apiKey = env[keyName]?.trim()
  const baseUrl = (env[`${prefix}_BASE_URL`]?.trim() || (name === 'agentrouter'
    ? 'https://agentrouter.org/v1'
    : 'https://api.groq.com/openai/v1')).replace(/\/+$/, '')
  const defaultModel = name === 'agentrouter' ? DEFAULT_AGENTROUTER_MODEL : DEFAULT_GROQ_MODEL
  const resolveModel = model => name === 'groq' ? resolveGroqModel(model, env) : model
  const chatModel = resolveModel(env[`${prefix}_MODEL_CHAT`]?.trim() || defaultModel)
  const judgeModel = resolveModel(env[`${prefix}_MODEL_JUDGE`]?.trim() || defaultModel)
  const maxChatModel = resolveModel(env[`${prefix}_MODEL_CHAT_MAX`]?.trim() || chatModel)
  const transport = name === 'agentrouter' ? (env.AGENTROUTER_TRANSPORT?.trim().toLowerCase() || 'openai') : 'openai'
  if (!['openai', 'codex-cli'].includes(transport)) throw new Error('AGENTROUTER_TRANSPORT must be openai or codex-cli')
  const cliMode = env.AGENTROUTER_CODEX_MODE?.trim().toLowerCase() || 'app-server'
  if (transport === 'codex-cli' && !['app-server', 'exec'].includes(cliMode)) throw new Error('AGENTROUTER_CODEX_MODE must be app-server or exec')
  const worker = transport === 'codex-cli' && cliMode === 'app-server' && !runCli ? createCodexAppServer({
    apiKey, baseUrl, executable: env.AGENTROUTER_CODEX_EXECUTABLE?.trim() || 'codex', environment: env,
  }) : null
  const cli = transport === 'codex-cli' ? createCodexCliTransport({
    apiKey, baseUrl, executable: env.AGENTROUTER_CODEX_EXECUTABLE?.trim() || 'codex',
    timeoutMs: env.AGENTROUTER_CODEX_TIMEOUT_SECONDS ? Number(env.AGENTROUTER_CODEX_TIMEOUT_SECONDS) * 1000 : 60000,
    environment: env, runCli: runCli ?? worker?.run,
  }) : null
  const buildRequest = payload => {
    const request = { ...payload, model: payload.model || chatModel, options: { ...defaultOptions, ...payload.options } }
    return name === 'agentrouter' ? buildAgentRouterRequest(request) : buildGroqRequest(request, env)
  }
  return Object.freeze({
    name,
    transport,
    workerMode: cli ? cliMode : null,
    close: () => worker?.close() ?? Promise.resolve(),
    judgeTimeoutMs: cli ? 60000 : 30000,
    chatModel,
    judgeModel,
    maxChatModel,
    isConfigured: () => Boolean(apiKey) && (!cli || cli.isAvailable()),
    buildRequest,
    async complete(payload) {
      if (!apiKey) throw new Error(`Missing ${keyName}`)
      if (cli) {
        const budget = Number(payload.options?.num_predict ?? defaultOptions.num_predict ?? 220)
        const requestedEffort = payload.options?.reasoning_effort ?? defaultOptions.reasoning_effort
        const effort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(requestedEffort) ? requestedEffort : 'low'
        return cli.complete({ ...buildRequest(payload), reasoning_effort: effort, output_budget: Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : 220 }, payload.signal)
      }
      const response = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(buildRequest(payload)),
        signal: payload.signal,
      })
      // An upstream credential/client restriction is a server configuration
      // failure, not an expired Blur session. Do not retry or switch providers.
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => {})
        throw Object.assign(new Error('The practice service is temporarily unavailable. Please try again later.'), {
          statusCode: 503,
          code: 'AI_PROVIDER_AUTH_FAILED',
          provider: name,
          upstreamStatus: response.status,
        })
      }
      return response
    },
  })
}
