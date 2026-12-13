import {
  buildPreludeSystemPrompt,
  buildChoiceSystemPrompt,
  buildDraftCoachSystemPrompt,
  buildScenarioGeneratorSystemPrompt,
  buildSubtextXraySystemPrompt,
} from '../prompts/taskPrompts.js'
import { buildSessionEndSystemPrompt } from '../prompts/sessionControlPrompts.js'
import { dataBlock, scenarioData, characterData, sessionData, normalizeDialogue, isExplicitStopRequest, text } from '../prompts/promptContext.js'
import { stripControlTokens, containsEndToken } from '../prompts/sessionProtocol.js'
import { selectJudgeEvidence } from './judgePipeline.js'
import { runJsonTask } from './modelTasks.js'

export function normalizeChoices(raw, { requireStrategies = false } = {}) {
  if (!Array.isArray(raw?.choices) || raw.choices.length !== 3) throw new Error('Exactly three choices are required')
  const strategies = raw.choices.map(value => value?.strategy)
  if (requireStrategies || raw.choices.some(value => typeof value === 'object')) {
    if (new Set(strategies).size !== 3 || strategies.some(value => !['direct_reply', 'clarification', 'boundary', 'acknowledgment', 'explore', 'next_step'].includes(value))) throw new Error('Choices require three different relevant strategy values')
  }
  const choices = raw.choices.map(value => {
    const rawStr = text(typeof value === 'string' ? value : value?.text, 1000)
    return rawStr.replace(/^["'“”]+|["'“”]+$/g, '').trim()
  })
  if (choices.some(value => !value || value.length > 260 || containsEndToken(value) || /^(?:option\s+[a-c1-3]|choice\s+[a-c1-3]|you should\b|try to\b|be direct\b|keep it calm\b)/i.test(value))) throw new Error('Choices must be concise player dialogue')
  const normalized = choices.map(value => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim())
  if (new Set(normalized).size !== 3) throw new Error('Choices must differ')
  for (let i = 0; i < 3; i += 1) for (let j = 0; j < i; j += 1) {
    const a = new Set(normalized[i].split(' ')), b = new Set(normalized[j].split(' '))
    const overlap = [...a].filter(word => b.has(word)).length / new Set([...a, ...b]).size
    if (overlap > 0.9) throw new Error('Choices are near duplicates')
  }
  return { choices }
}
export function normalizePrelude(raw, { scenario } = {}) {
  if (!Array.isArray(raw?.lines) || raw.lines.length < 3 || raw.lines.length > 4) throw new Error('Prelude needs three or four lines')
  const lines = raw.lines.map(value => text(value, 1000))
  if (lines.some(line => !line || line.length > 180 || containsEndToken(line) || /\n/.test(line))) throw new Error('Invalid prelude line')
  if (lines.some(line => /\byou\s+(?:feel|think|decide|check|prepare|remember|nod|smile|agree|reach|turn|walk|notice)\b/i.test(line))) throw new Error('Prelude must not narrate the player taking actions or feeling emotions')
  if (scenario) {
    const normalize = value => String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '')
    const known = [scenario.description, scenario.ai_behavior_framing, scenario.start_prompt].map(normalize)
    const playerClaims = lines.flatMap(line => line.split(/(?<=[.!?])\s+/)).filter(line => /^(?:you|your)\b/i.test(line.trim()))
    if (playerClaims.some(line => !known.some(source => source.includes(normalize(line))))) throw new Error('Statements about the player must quote an established scenario sentence exactly')
  }
  return { lines }
}
export function normalizeSessionEnd(raw) {
  if (typeof raw?.should_end !== 'boolean') throw new Error('Ending decision must be boolean')
  if (!raw.should_end) return { should_end: false, reason: null, closing_message: '' }
  if (!['resolved', 'user_wants_to_stop', 'stalled', 'time_limit'].includes(raw.reason)) throw new Error('Invalid ending reason')
  return { should_end: true, reason: raw.reason, closing_message: stripControlTokens(text(raw.closing_message, 300)) }
}
const DRAFT_VERDICTS = new Set(['ready', 'hedging', 'over_apologizing', 'passive', 'too_sharp'])
export function normalizeDraftCoach(raw) {
  const verdict = String(raw?.verdict ?? '').trim().toLowerCase()
  if (!DRAFT_VERDICTS.has(verdict)) throw new Error('Invalid draft coach verdict')
  const flag = stripControlTokens(text(raw?.flag, 80))
  const nudge = stripControlTokens(text(raw?.nudge, 240))
  if (!flag || !nudge) throw new Error('Draft coach flag and nudge are required')
  const fillerWords = Array.isArray(raw?.filler_words)
    ? [...new Set(raw.filler_words.map(item => text(item, 40).toLowerCase()).filter(Boolean))].slice(0, 8)
    : []
  return { verdict, flag, nudge, filler_words: fillerWords }
}
export function normalizeGeneratedScenario(raw) {
  const title = stripControlTokens(text(raw?.title, 120))
  const description = stripControlTokens(text(raw?.description, 2000))
  const aiBehaviorFraming = stripControlTokens(text(raw?.ai_behavior_framing, 2500))
  const startPrompt = stripControlTokens(text(raw?.start_prompt, 800))
  if (!title || !description || !aiBehaviorFraming || !startPrompt) {
    throw new Error('Generated scenario requires title, description, framing, and start_prompt')
  }
  if (/\[[^\]]{1,40}\]/.test(startPrompt)) {
    throw new Error('Generated start_prompt must not contain bracketed placeholders')
  }
  const diffRaw = String(raw?.difficulty ?? 'Medium').trim().toLowerCase()
  const difficulty = diffRaw === 'easy' ? 'Easy' : diffRaw === 'hard' ? 'Hard' : 'Medium'
  const tags = Array.isArray(raw?.tags)
    ? [...new Set(raw.tags.map(t => text(t, 32).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '')).filter(Boolean))].slice(0, 5)
    : []
  return {
    title,
    description,
    difficulty,
    tags: tags.length ? tags : ['real-life', 'custom'],
    ai_behavior_framing: aiBehaviorFraming,
    start_prompt: startPrompt,
  }
}
export function normalizeSubtextXray(raw, { messages = [] } = {}) {
  if (!Array.isArray(raw?.turns)) throw new Error('Subtext X-Ray turns array is required')
  const normalized = normalizeDialogue(messages)
  const validUserIndices = new Set(normalized.filter(m => m.role === 'user').map(m => m.idx))
  const seen = new Set()
  const turns = []
  for (const item of raw.turns) {
    const idx = Number(item?.message_index)
    if (!Number.isInteger(idx) || !validUserIndices.has(idx) || seen.has(idx)) continue
    const stanceShift = stripControlTokens(text(item?.stance_shift, 80))
    const subtext = stripControlTokens(text(item?.subtext, 280))
    const impact = String(item?.impact ?? '').trim().toLowerCase()
    if (!stanceShift || !subtext || !['positive', 'neutral', 'friction'].includes(impact)) continue
    const strongerPhrasing = impact === 'friction' ? stripControlTokens(text(item?.stronger_phrasing, 280)) : ''
    seen.add(idx)
    turns.push({
      message_index: idx,
      stance_shift: stanceShift,
      subtext,
      impact,
      stronger_phrasing: strongerPhrasing,
    })
    if (turns.length >= 8) break
  }
  if (validUserIndices.size > 0 && turns.length === 0) {
    throw new Error('Subtext X-Ray must annotate at least one valid user message index')
  }
  turns.sort((a, b) => a.message_index - b.message_index)
  return { turns }
}
export function factualPrelude(scenario = {}, character = {}) {
  const description = text(scenario.description, 4000).split(/(?<=[.!?])\s+/).find(sentence => sentence.length <= 160)
  return { lines: [text(scenario.title, 140) || 'A conversation is about to begin.', `${text(character.name, 80) || 'Your conversation partner'}${character.role ? ` — ${text(character.role, 80)}` : ''}.`, description || 'Take a moment to consider what you want to say.'], _fallback: true }
}
const STRATEGY_ALIASES = {
  direct: 'direct_reply',
  direct_response: 'direct_reply',
  clarify: 'clarification',
  acknowledge: 'acknowledgment',
  empathy: 'acknowledgment',
  curious: 'explore',
  question: 'explore',
  next: 'next_step',
  'next step': 'next_step',
  set_boundary: 'boundary',
}

function canonicalStrategy(raw) {
  const key = String(raw ?? '').trim().toLowerCase().replace(/-/g, '_')
  return STRATEGY_ALIASES[key] || key
}

function slimScenario(scenario) {
  const data = scenarioData(scenario)
  return {
    title: data.title,
    description: data.description,
    practice_goal: data.practice_goal,
    difficulty: data.difficulty,
    tags: data.tags,
  }
}

function slimCharacter(character) {
  const data = characterData(character)
  return {
    name: data.name,
    role: data.role,
    age: data.age,
    description: data.description,
  }
}

export async function runAiTask(body, dependencies) {
  const { task, scenario = {}, character = {}, messages = [], sessionContext = {}, userProfile = {}, previousChoices = [], draftText = '', situationText = '' } = body
  if (!['prelude', 'choices', 'session_end', 'draft_coach', 'scenario_generator', 'subtext_xray'].includes(task)) throw Object.assign(new Error('Unknown AI task'), { statusCode: 400 })
  if (task === 'draft_coach') {
    const cleanDraft = text(draftText, 600)
    if (!cleanDraft) throw Object.assign(new Error('Write a draft reply first.'), { statusCode: 400 })
  }
  if (task === 'scenario_generator') {
    const cleanSituation = text(situationText, 1200)
    if (cleanSituation.length < 8) throw Object.assign(new Error('Describe the situation or paste the message first.'), { statusCode: 400 })
  }
  const lastPlayer = normalizeDialogue(messages).filter(m => m.role === 'user').at(-1)?.content ?? ''
  if (task === 'session_end' && isExplicitStopRequest(lastPlayer)) return { should_end: true, reason: 'user_wants_to_stop', closing_message: '' }
  if (task === 'session_end' && !lastPlayer) return { should_end: false, reason: null, closing_message: '' }
  if (task === 'subtext_xray' && !normalizeDialogue(messages).some(m => m.role === 'user')) {
    return { turns: [] }
  }
  const playerFirst = text(userProfile?.first_name, 80) || text(userProfile?.username, 80)
  const playerFull = [text(userProfile?.first_name, 80), text(userProfile?.last_name, 80)].filter(Boolean).join(' ') || text(userProfile?.username, 80)
  const playerProfile = playerFirst || playerFull ? { first_name: playerFirst, display_name: playerFull } : null
  const avoidRepeating = Array.isArray(previousChoices)
    ? previousChoices.map(item => text(typeof item === 'string' ? item : item?.text, 220)).filter(Boolean).slice(0, 3)
    : []
  const session = sessionData(sessionContext, scenario)
  const input = task === 'scenario_generator'
    ? dataBlock('SCENARIO GENERATOR INPUT', {
        situation_text: text(situationText, 1200),
      })
    : task === 'prelude'
      ? dataBlock('TASK INPUT', {
          scenario: scenarioData(scenario),
          character: slimCharacter(character),
          session,
        })
      : task === 'choices'
        ? dataBlock('TASK INPUT', {
            scenario: slimScenario(scenario),
            character: slimCharacter(character),
            session,
            ...(playerProfile ? { player_profile: playerProfile } : {}),
            ...(avoidRepeating.length ? { avoid_repeating: avoidRepeating } : {}),
            evidence: selectJudgeEvidence(messages, { maxChars: 4000, maxMessages: 8 }),
          })
        : task === 'draft_coach'
          ? dataBlock('TASK INPUT', {
              scenario: slimScenario(scenario),
              character: slimCharacter(character),
              draft_text: text(draftText, 600),
              evidence: selectJudgeEvidence(messages, { maxChars: 3500, maxMessages: 6 }),
            })
          : task === 'session_end'
            ? dataBlock('TASK INPUT', {
                scenario: slimScenario(scenario),
                character: slimCharacter(character),
                external_limit_reached: sessionContext?.external_limit_reached === true,
                evidence: selectJudgeEvidence(messages, { maxChars: 4000, maxMessages: 8 }),
              })
            : dataBlock('TASK INPUT', {
                scenario: slimScenario(scenario),
                character: characterData(character),
                session,
                ...(playerProfile ? { player_profile: playerProfile } : {}),
                evidence: selectJudgeEvidence(messages, { maxChars: 14000, maxMessages: 28 }),
              })
  let choiceStrategies = []
  const spec = task === 'prelude' ? { system: buildPreludeSystemPrompt(), validate: value => normalizePrelude(value, { scenario }), maxTokens: 320, temperature: 0.45 }
    : task === 'choices' ? {
        system: buildChoiceSystemPrompt(),
        validate: value => {
          const coerced = value && Array.isArray(value.choices)
            ? {
                ...value,
                choices: value.choices.map(item => (
                  item && typeof item === 'object'
                    ? { ...item, strategy: canonicalStrategy(item.strategy) }
                    : item
                )),
              }
            : value
          const normalized = normalizeChoices(coerced, { requireStrategies: true })
          choiceStrategies = Array.isArray(coerced?.choices) ? coerced.choices.map(item => item?.strategy).filter(Boolean) : []
          return normalized
        },
        maxTokens: 420,
        temperature: 0.55,
        attempts: 2,
        repairHint: 'Return {"choices":[{"strategy":"...","text":"..."}]} with 3 distinct strategies from [direct_reply, clarification, boundary, acknowledgment, explore, next_step] and natural spoken replies under 180 chars.',
      }
      : task === 'draft_coach' ? {
          system: buildDraftCoachSystemPrompt(),
          validate: normalizeDraftCoach,
          maxTokens: 260,
          temperature: 0.25,
        }
      : task === 'scenario_generator' ? {
          system: buildScenarioGeneratorSystemPrompt(),
          validate: normalizeGeneratedScenario,
          maxTokens: 650,
          temperature: 0.5,
        }
      : task === 'subtext_xray' ? {
          system: buildSubtextXraySystemPrompt(),
          validate: value => normalizeSubtextXray(value, { messages }),
          maxTokens: 850,
          temperature: 0.2,
        }
      : { system: buildSessionEndSystemPrompt(), validate: value => { const decision = normalizeSessionEnd(value); return decision.reason === 'time_limit' && sessionContext?.external_limit_reached !== true ? { should_end: false, reason: null, closing_message: '' } : decision }, maxTokens: 220, temperature: 0 }
  try {
    const out = await runJsonTask({ ...dependencies, ...spec, label: task, input })
    return task === 'choices' && choiceStrategies.length === 3 ? { ...out, strategies: choiceStrategies } : out
  }
  catch (error) {
    if (task === 'prelude') return factualPrelude(scenario, character)
    if (task === 'session_end') return { should_end: false, reason: null, closing_message: '', _unavailable: true }
    throw error
  }
}

