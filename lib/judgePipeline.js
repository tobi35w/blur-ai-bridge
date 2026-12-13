import { normalizeDialogue } from '../prompts/promptContext.js'
import { buildBridgeJudgeSystemPrompt, buildBridgeJudgeUserPrompt } from '../prompts/judgingPrompts.js'
import { normalizeJudgeResult, buildUnratedJudgement } from '../prompts/judgeRules.mjs'
import { runJsonTask } from './modelTasks.js'

export function selectJudgeEvidence(messages = [], { maxChars = 18000, maxMessages = 60, maxMessageChars = 4000 } = {}) {
  const clean = normalizeDialogue(messages)
  const budget = Math.max(1200, Math.min(64000, Number(maxChars) || 18000))
  const itemLimit = Math.max(4, Math.min(160, Number(maxMessages) || 60))
  const perMessage = Math.max(200, Math.min(8000, Number(maxMessageChars) || 4000, Math.floor(budget / 3)))
  const entries = clean.map(m => {
    const truncated = m.content.length > perMessage
    const half = Math.floor((perMessage - 45) / 2)
    return { i: m.idx, role: m.role, ...(m.input_mode ? { input_mode: m.input_mode } : {}), text: truncated ? `${m.content.slice(0, half)}\n[... middle of this message omitted ...]\n${m.content.slice(-half)}` : m.content, ...(truncated ? { truncated: true, original_characters: m.content.length } : {}) }
  })
  const picked = new Map()
  let used = 0
  const add = index => {
    const entry = entries[index]
    if (!entry || picked.has(entry.i) || picked.size >= itemLimit) return
    const size = JSON.stringify(entry).length + 1
    if (used + size > budget) return
    picked.set(entry.i, entry); used += size
  }
  // Reserve recent dialogue first, so a later chronological sort cannot discard the resolution.
  for (let i = entries.length - 1; i >= Math.max(0, entries.length - 12); i -= 1) add(i)
  add(0); add(1)
  if (entries.length <= itemLimit) { for (let i = 2; i < entries.length - 12; i += 1) add(i) }
  else {
    // Evenly sample intact adjacent exchanges; no preference for anger or apology keywords.
    for (let step = 1; step <= itemLimit; step += 1) {
      const i = Math.floor(step * Math.max(0, entries.length - 12) / (itemLimit + 1))
      add(i); add(i + 1)
    }
  }
  const selected = [...picked.values()].sort((a, b) => a.i - b.i)
  return { messages: selected, total_messages: entries.length, omitted_messages: entries.length - selected.length, truncated_messages: selected.filter(m => m.truncated).length }
}

export async function assessConversation(input, dependencies) {
  const messages = Array.isArray(input.messages) ? input.messages : []
  if (!normalizeDialogue(messages).some(m => m.role === 'user')) return buildUnratedJudgement({ messages, status: 'insufficient_evidence' })
  const evidence = selectJudgeEvidence(messages)
  const playerIndices = evidence.messages.filter(m => m.role === 'user').map(m => m.i)
  try {
    return await runJsonTask({
      ...dependencies,
      timeoutMs: dependencies.judgeTimeoutMs ?? 30000,
      label: 'judge',
      system: buildBridgeJudgeSystemPrompt(),
      input: buildBridgeJudgeUserPrompt({ ...input, evidence }),
      maxTokens: 1600,
      temperature: 0,
      attempts: 2,
      repairHint: `Citations must be integer arrays containing at least one user index from ${JSON.stringify(playerIndices)}. Score at least clarity and social_calibration with citations.`,
      validate: raw => normalizeJudgeResult(raw, { messages, evidence }),
    })
  } catch (error) {
    if (error.code === 'DAILY_AI_LIMIT') throw error
    return buildUnratedJudgement({ messages, sourceError: error.message })
  }
}

