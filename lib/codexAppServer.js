import { spawn } from 'node:child_process'
import { Buffer } from 'node:buffer'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { buildCodexPrompt, classifyFailure, resolveCodexExecutable, terminateChild, workerEnvironment, WORKER_INSTRUCTIONS } from './codexCliTransport.js'

const unavailable = () => Object.assign(new Error('The AI worker is unavailable. Please retry.'), { statusCode: 503, code: 'AI_PROVIDER_UNAVAILABLE' })
const timeoutError = () => Object.assign(new Error('The AI request timed out. Please retry.'), { statusCode: 503, code: 'AI_PROVIDER_TIMEOUT' })
const MAX_BYTES = 1_000_000

// Reuse the native CLI process, never a conversation. Every inference gets a
// fresh ephemeral thread and only final-message deltas reach the app.
export function createCodexAppServer({ apiKey, baseUrl, executable, environment = process.env, spawnImpl = spawn, idleMs = 120000 } = {}) {
  let current, starting, idle, closing = false
  const pending = new Map()
  const turns = new Map()
  let sequence = 0, active = 0
  const send = (worker, message) => {
    if (worker.closed || !worker.child.stdin.writable) throw unavailable()
    worker.child.stdin.write(JSON.stringify(message) + '\n')
  }
  const rpc = (worker, method, params, signal) => new Promise((resolve, reject) => {
    const id = ++sequence
    const abort = () => { pending.delete(id); reject(signal.reason) }
    if (signal?.aborted) return reject(signal.reason)
    const finish = fn => value => { signal?.removeEventListener('abort', abort); fn(value) }
    pending.set(id, { worker, resolve: finish(resolve), reject: finish(reject) })
    signal?.addEventListener('abort', abort, { once: true })
    try { send(worker, { id, method, params }) }
    catch (error) { pending.delete(id); finish(reject)(error) }
  })
  const stop = async worker => {
    if (!worker || worker.closed) return
    worker.closed = true
    if (current === worker) current = null
    worker.fail(unavailable())
    await terminateChild(worker.child)
    worker.lines.close()
    // This is always the exact directory returned by mkdtemp, under tmpdir.
    if (path.dirname(worker.root) === path.resolve(tmpdir()) && path.basename(worker.root).startsWith('blur-codex-worker-'))
      await rm(worker.root, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
  const start = async () => {
    const resolved = resolveCodexExecutable(executable, environment)
    if (!resolved) throw Object.assign(unavailable(), { code: 'AI_CLI_NOT_FOUND' })
    const root = await mkdtemp(path.join(path.resolve(tmpdir()), 'blur-codex-worker-'))
    const workspace = path.join(root, 'workspace')
    await Promise.all(['workspace', 'home/.codex', 'home/appdata', 'home/localappdata', 'tmp'].map(directory => mkdir(path.join(root, directory), { recursive: true })))
    const config = {
      model_provider: 'agentrouter',
      'model_providers.agentrouter.name': 'AgentRouter',
      'model_providers.agentrouter.base_url': baseUrl,
      'model_providers.agentrouter.env_key': 'CODEX_GATEWAY_API_KEY',
      'model_providers.agentrouter.wire_api': 'responses',
      'model_providers.agentrouter.requires_openai_auth': false,
      'model_providers.agentrouter.request_max_retries': 1,
      'model_providers.agentrouter.stream_max_retries': 1,
      'features.shell_tool': false, 'features.plugins': false,
      'features.remote_plugin': false, 'features.apps': false,
      'features.multi_agent': false, 'features.shell_snapshot': false,
      'features.in_app_browser': false, 'features.memories': false,
      'skills.include_instructions': false, web_search: 'disabled',
    }
    const args = ['app-server', '--listen', 'stdio://']
    for (const [key, value] of Object.entries(config)) args.push('-c', `${key}=${JSON.stringify(value)}`)
    const child = spawnImpl(resolved, args, { cwd: workspace, env: workerEnvironment(environment, root, apiKey), stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true, detached: process.platform !== 'win32' })
    const worker = { root, workspace, child, closed: false, lines: createInterface({ input: child.stdout }), diagnostics: Buffer.alloc(0) }
    worker.fail = error => {
      for (const [id, entry] of pending) if (entry.worker === worker) { pending.delete(id); entry.reject(error) }
      for (const turn of turns.values()) if (turn.worker === worker) turn.reject(error)
    }
    child.stdin.on('error', () => {})
    child.stderr.on('data', chunk => { worker.diagnostics = Buffer.concat([worker.diagnostics, chunk]).subarray(-65536) })
    child.once('error', () => { worker.fail(unavailable()); void stop(worker) })
    child.once('close', () => { worker.fail(classifyFailure(worker.diagnostics)); void stop(worker) })
    worker.lines.on('line', line => {
      try {
        if (Buffer.byteLength(line) > MAX_BYTES) throw unavailable()
        const event = JSON.parse(line)
        if (event.id != null && event.method) {
          // Inference workers never execute approvals, tools or external actions.
          send(worker, { id: event.id, error: { code: -32601, message: 'External actions are disabled.' } })
          return
        }
        if (event.id != null) {
          const entry = pending.get(event.id)
          if (entry?.worker !== worker) return
          pending.delete(event.id)
          if (event.error) entry.reject(classifyFailure(Buffer.from(JSON.stringify(event.error))))
          else entry.resolve(event.result)
          return
        }
        const turn = turns.get(event.params?.threadId)
        if (turn?.worker === worker) turn.event(event)
      } catch { worker.fail(unavailable()); void stop(worker) }
    })
    try {
      await rpc(worker, 'initialize', { clientInfo: { name: 'blur_inference', title: 'Blur AI', version: '1.0.0' }, capabilities: { experimentalApi: true } }, AbortSignal.timeout(10000))
      send(worker, { method: 'initialized', params: {} })
      if (closing) throw unavailable()
      current = worker
      return worker
    } catch (error) { await stop(worker); throw error }
  }
  const acquire = async () => {
    clearTimeout(idle)
    if (closing) throw unavailable()
    if (current && !current.closed) return current
    if (!starting) starting = start().finally(() => { starting = null })
    return starting
  }
  return {
    async run({ request, signal: externalSignal, timeoutMs = 60000, onDelta }) {
      // Validate before starting any worker or constructing a remote request.
      const prompt = buildCodexPrompt(request)
      const signal = externalSignal ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
      signal.throwIfAborted()
      active += 1
      let worker, threadId, turnId, abort, rejectTurn
      try {
        worker = await acquire()
        signal.throwIfAborted()
        const started = await rpc(worker, 'thread/start', {
          model: request.model, modelProvider: 'agentrouter', cwd: worker.workspace,
          approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true,
          baseInstructions: WORKER_INSTRUCTIONS,
          developerInstructions: 'Apply the application instructions in the input. Return the final answer only.',
        }, AbortSignal.timeout(10000))
        threadId = started?.thread?.id
        if (!threadId) throw unavailable()
        signal.throwIfAborted()
        const result = new Promise((resolve, reject) => {
          rejectTurn = reject
          const items = new Map()
          let output = '', final = '', outputBytes = 0
          turns.set(threadId, { worker, reject, event({ method, params }) {
            const item = params.item
            if (method === 'turn/started') turnId = params.turn?.id
            if (method === 'item/started' && item) items.set(item.id, item)
            if (method === 'item/agentMessage/delta') {
              const known = items.get(params.itemId)
              if (known?.phase && known.phase !== 'final_answer') return
              const delta = params.delta
              if (typeof delta !== 'string') return
              outputBytes += Buffer.byteLength(delta)
              if (outputBytes > MAX_BYTES) return reject(unavailable())
              output += delta
              onDelta?.(delta)
            }
            if (method === 'item/completed' && item?.type === 'agentMessage' && (!item.phase || item.phase === 'final_answer')) final = item.text ?? ''
            if (method === 'error' && !params.willRetry) reject(classifyFailure(Buffer.from(JSON.stringify(params.error ?? {}))))
            if (method === 'turn/completed') {
              if (params.turn?.status !== 'completed') return reject(classifyFailure(Buffer.from(JSON.stringify(params.turn?.error ?? {}))))
              const content = final || output
              if (!content.trim() || Buffer.byteLength(content) > MAX_BYTES || (output && output !== content)) return reject(unavailable())
              resolve(content)
            }
          } })
          abort = () => reject(signal.reason?.name === 'TimeoutError' ? timeoutError() : signal.reason)
          signal.addEventListener('abort', abort, { once: true })
          if (signal.aborted) abort()
        })
        // Attach rejection handling before waiting for turn/start to prevent a
        // cancellation or immediate provider failure becoming unhandled.
        result.catch(() => {})
        const outputSchema = request.response_format?.type === 'json_schema' ? request.response_format.json_schema?.schema : undefined
        const startedTurn = await rpc(worker, 'turn/start', {
          threadId, input: [{ type: 'text', text: prompt }], model: request.model,
          effort: request.reasoning_effort || 'low', summary: 'none',
          ...(outputSchema ? { outputSchema } : {}),
        }, signal)
        turnId = startedTurn?.turn?.id
        return await result
      } catch (error) {
        rejectTurn?.(error)
        if (worker && threadId && turnId && !worker.closed)
          await rpc(worker, 'turn/interrupt', { threadId, turnId }, AbortSignal.timeout(2000)).catch(error => error.name === 'TimeoutError' ? stop(worker) : undefined)
        throw signal.reason?.name === 'TimeoutError' ? timeoutError() : error
      } finally {
        if (abort) signal.removeEventListener('abort', abort)
        if (threadId) {
          turns.delete(threadId)
          if (!worker.closed) await rpc(worker, 'thread/unsubscribe', { threadId }, AbortSignal.timeout(2000)).catch(() => stop(worker))
        }
        active -= 1
        if (!active && current) { idle = setTimeout(() => void stop(current), idleMs); idle.unref?.() }
      }
    },
    async close() {
      closing = true
      clearTimeout(idle)
      if (starting) await starting.catch(() => {})
      await stop(current)
    },
  }
}
