const TASKS = new Set([
  'chat',
  'chat-stream',
  'reply-grounding',
  'judge',
  'prelude',
  'choices',
  'session_end',
  'draft_coach',
  'scenario_generator',
  'subtext_xray',
  'model-response',
  'practice-patterns',
  'challenges',
  'transcribe',
  'transcribe-polish',
])

const nonNegativeInt = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function failureCode(error) {
  if (error?.code === 'DAILY_AI_LIMIT') return 'daily_allowance'
  if (error?.statusCode === 429) return 'provider_rate_limit'
  if (error?.statusCode >= 500) return 'provider_unavailable'
  if (error?.statusCode >= 400) return 'provider_rejected'
  if (['AbortError', 'TimeoutError'].includes(error?.name)) return 'timeout'
  if (error?.name === 'TypeError') return 'network_or_runtime'
  return 'invalid_or_incomplete_output'
}

// Only server-owned stage names and numeric counters enter operational metrics.
// Never retain prompts, outputs, exception text, account IDs or provider headers.
export function createTaskMetrics({ now = Date.now } = {}) {
  const stages = new Map()
  const ensureStage = (label) => {
    const stage = TASKS.has(label) ? label : 'other'
    if (!stages.has(stage)) {
      stages.set(stage, {
        stage,
        total: 0,
        failures: 0,
        active: 0,
        peak_active: 0,
        total_ms: 0,
        last_ms: 0,
        last_failure: null,
        prompt_tokens: 0,
        completion_tokens: 0,
        cached_tokens: 0,
        total_tokens: 0,
        retries: 0,
      })
    }
    return stages.get(stage)
  }
  return {
    async measure(label, task) {
      const stats = ensureStage(label)
      const started = now()
      stats.active++
      stats.peak_active = Math.max(stats.peak_active, stats.active)
      try {
        return await task()
      } catch (error) {
        stats.failures++
        stats.last_failure = failureCode(error)
        throw error
      } finally {
        const elapsed = Math.max(0, now() - started)
        stats.active--
        stats.total++
        stats.total_ms += elapsed
        stats.last_ms = Math.round(elapsed)
      }
    },
    recordUsage(label, usage, { retry = false } = {}) {
      const stats = ensureStage(label)
      if (retry) stats.retries++
      if (!usage || typeof usage !== 'object') return
      const prompt = nonNegativeInt(usage.prompt_tokens)
      const completion = nonNegativeInt(usage.completion_tokens)
      const total = nonNegativeInt(usage.total_tokens) || prompt + completion
      const cached = nonNegativeInt(
        usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens,
      )
      stats.prompt_tokens += prompt
      stats.completion_tokens += completion
      stats.cached_tokens += cached
      stats.total_tokens += total
    },
    snapshot() {
      return [...stages.values()]
        .map(({ total_ms, ...stats }) => ({
          ...stats,
          avg_ms: stats.total ? Math.round(total_ms / stats.total) : 0,
        }))
        .sort((a, b) => a.stage.localeCompare(b.stage))
    },
  }
}
