import { OPENING_TURN_RULES } from '../prompts/aiBehaviorPrompts.js'
import { buildReplyGroundingSystemPrompt } from '../prompts/taskPrompts.js'
import { dataBlock, normalizeDialogue, normalizeDifficulty, text, traitNumber } from '../prompts/promptContext.js'
import { containsEndToken } from '../prompts/sessionProtocol.js'
import { runJsonTask } from './modelTasks.js'

export function needsReplyGrounding({ phase, messages = [] } = {}) {
  if (phase === 'opening') return true
  const question = normalizeDialogue(messages).filter(message => message.role === 'user').at(-1)?.content || ''
  return /\b(?:who taught|how did you|where did you|when did you|where (?:are you|were you|do you) (?:from|born|grow)|what (?:is|was|are|were)(?: your)? .*(?:hobby|hobbies|childhood|family|job|school)|tell me about your|do you have (?:any )?(?:kids|children|siblings|a (?:partner|wife|husband))|your (?:childhood|past|family|parents|hometown)|when you were (?:young|little|a child))\b/i.test(question)
}

export function replyGroundingSources({ character = {}, scenario = {}, messages = [], phase } = {}) {
  // Hidden psychology affects portrayal, but is not a public biography to recite.
  return {
    character: [text(character.name, 100), text(character.role, 160), typeof character.age === 'number' ? `Age: ${character.age}` : '', text(character.description, 2000)].filter(Boolean).join('\n'),
    scenario: [text(scenario.title, 160), text(scenario.description, 2000), text(scenario.ai_behavior_framing, 2500), text(scenario.start_prompt, 800)].filter(Boolean).join('\n'),
    player: phase === 'opening' ? '' : normalizeDialogue(messages).filter(message => message.role === 'user').slice(-8).map(message => message.content).join('\n'),
  }
}

export function normalizeGroundedReply(raw, sources, speakerName) {
  const reply = text(raw?.reply, 2000)
  if (!reply || containsEndToken(reply) || !Array.isArray(raw?.supporting_quotes)) throw new Error('A grounded character reply and source quotes are required')
  if (raw.speaker_name !== speakerName) throw new Error('The reply must belong to the exact named character, not the player')
  const normalize = value => String(value).normalize('NFKC').replace(/\s+/g, ' ').trim()
  for (const quote of raw.supporting_quotes) {
    if (!['character', 'scenario', 'player'].includes(quote?.source) || typeof quote.quote !== 'string' || !quote.quote.trim() || !normalize(sources[quote.source]).includes(normalize(quote.quote))) throw new Error('Supporting quotes must match the actual source text')
  }
  return reply
}

export async function groundCharacterReply({ draft, character, scenario, messages = [], phase, signal, sessionContext }, dependencies) {
  return groundedReply({ draft, character, scenario, messages, phase, signal, sessionContext }, dependencies)
}

export async function generateGroundedCharacterReply(input, dependencies) {
  return groundedReply(input, dependencies, true)
}

async function groundedReply({ draft, character, scenario, messages = [], phase, signal, sessionContext }, dependencies, generate = false) {
  const sources = replyGroundingSources({ character, scenario, messages, phase })
  const speaker = {
    name: text(character?.name, 100) || 'Conversation partner',
    participant: 'character',
    recipient: 'player',
  }
  const voice = generate ? {
    traits: Object.fromEntries(['warmth', 'directness', 'patience', 'humor', 'strictness'].map(key => [key, traitNumber(character?.[key])])),
    difficulty: normalizeDifficulty(sessionContext?.difficulty ?? scenario?.difficulty),
    ...(sessionContext?.practice_mode ? { practice_mode: sessionContext.practice_mode } : {}),
    ...(sessionContext?.focus_skill ? { focus_skill: sessionContext.focus_skill } : {}),
    ...(sessionContext?.pressure_stage ? { pressure_stage: sessionContext.pressure_stage } : {}),
  } : null
  const conversation = phase === 'opening' ? [] : normalizeDialogue(messages).slice(-8).map(message => ({ role: message.role, text: message.content }))
  const system = [buildReplyGroundingSystemPrompt({ generate }), generate && phase === 'opening' ? OPENING_TURN_RULES : ''].filter(Boolean).join('\n\n')
  return runJsonTask({
    ...dependencies,
    signal,
    label: 'reply-grounding',
    system,
    input: dataBlock('REPLY TO VERIFY', {
      speaker,
      phase: phase === 'opening' ? 'opening' : 'reply',
      ...(voice ? { voice } : {}),
      sources,
      ...(conversation.length ? { conversation } : {}),
      ...(!generate ? { draft: text(draft, 3000) } : {}),
    }),
    maxTokens: 420,
    temperature: 0,
    validate: raw => normalizeGroundedReply(raw, sources, speaker.name),
  })
}
