import { safeParseModelJson } from './modelParsing.js'

// All structured features share a bounded request/retry policy and validate before returning data.
export async function runJsonTask({ label, model, system, input, maxTokens = 1600, temperature = 0.2, reasoningEffort, attempts = 2, repairHint, validate = value => value, complete, signal: externalSignal, timeoutMs = 30000, withCapacity = (_label, task) => task(), recordUsage }) {
  return withCapacity(label, async () => {
    const boundedTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(90000, Math.floor(timeoutMs)) : 30000
    const timeout = AbortSignal.timeout(boundedTimeout)
    const signal = externalSignal ? AbortSignal.any([timeout, externalSignal]) : timeout
    const maxAttempts = Math.max(1, Math.min(3, Number(attempts) || 2))
    let lastError
    let lastRawContent = ''
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const messages = [{ role: 'system', content: system }, { role: 'user', content: input }]
        if (attempt) {
          if (lastRawContent) messages.push({ role: 'assistant', content: lastRawContent.slice(0, 2500) })
          messages.push({ role: 'user', content: `The previous answer did not pass validation. Diagnostic data: ${JSON.stringify({ error: String(lastError?.message || 'Invalid output').slice(0, 240), ...(repairHint ? { hint: repairHint } : {}) })}. Regenerate the answer using the exact JSON contract. Correct that issue and check required fields, valid evidence indices, enum values and numeric ranges. Return no commentary.` })
        }
        const response = await complete({ model, messages, options: { temperature: attempt && temperature > 0.35 ? 0.35 : temperature, top_p: 0.9, num_predict: maxTokens, ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}) }, stream: false, signal, responseFormat: attempt ? undefined : { type: 'json_object' } })
        if (!response.ok) {
          const error = new Error(`Model request failed (${response.status})`)
          error.statusCode = response.status
          if (response.status === 429 || response.status >= 500) throw error
          if (!attempt) { lastError = error; continue }
          throw error
        }
        const data = await response.json()
        const choice = data?.choices?.[0]
        const rawContent = choice?.message?.content ?? ''
        lastRawContent = typeof rawContent === 'string' ? rawContent : ''
        recordUsage?.(label, data?.usage, { retry: attempt > 0 })
        if (choice?.finish_reason === 'length') throw new Error('Model output was incomplete')
        const parsed = safeParseModelJson(lastRawContent)
        return validate(parsed)
      } catch (error) {
        lastError = error
        if (signal.aborted || error.statusCode === 429 || error.statusCode >= 500) throw error
      }
    }
    throw lastError ?? new Error('Model response did not match the contract')
  })
}

