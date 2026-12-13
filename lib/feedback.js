import { normalizeDialogue, dataBlock, scenarioData, characterData, text } from '../prompts/promptContext.js'
import { groundedCategoryScores, RUBRIC_VERSION } from '../prompts/judgeRules.mjs'
import { stripControlTokens } from '../prompts/sessionProtocol.js'
import { selectJudgeEvidence } from './judgePipeline.js'
export function buildWorkshopInput({ scenario, character, conversation, judgeResult }) {
  const dialogue = normalizeDialogue(conversation)
  const requested = judgeResult?.improvement_target
  const supported = judgeResult?.observations?.some(o => o?.kind === 'improvement' && o?.citations?.includes(requested?.message_index))
  const improvement = supported ? dialogue.find(m => m.idx === requested?.message_index && m.role === 'user') : null
  const target = improvement ?? dialogue.filter(m => m.role === 'user').at(-1) ?? null
  const input = {
    scenario: scenarioData(scenario), character: characterData(character), evidence: selectJudgeEvidence(conversation, { maxChars: 10000, maxMessages: 20 }),
    role_map: { user: 'The player who wrote the target message. Preserve their role and intent.', character: `${text(character?.name, 100) || 'The assigned character'}: the conversation partner, not the author of the target.` },
    target: target ? { i: target.idx, text: target.content } : null, target_kind: improvement ? 'improvement' : 'alternative', focus: improvement ? text(requested.focus, 220) : '',
    feedback: { summary: text(judgeResult?.summary, 650), observations: (judgeResult?.observations ?? []).slice(0, 5), tips: (judgeResult?.tips ?? []).slice(0, 3) },
  }
  return { input: dataBlock('WORKSHOP INPUT', input), target, targetKind: input.target_kind }
}
const normalizeQuote = (value) =>
  String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201F\u2033]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()

const sameQuote = (a, b) => normalizeQuote(a) === normalizeQuote(b)

export function normalizeWorkshop(raw, target, targetKind) {
  if (!target) return { rewrite: { original: '', improved: '', explanation: '' }, ideal_exchange: [] }
  const improved = stripControlTokens(text(raw?.rewrite?.improved, 1200)), explanation = text(raw?.rewrite?.explanation, 800)
  if (!improved || !explanation || !sameQuote(raw?.rewrite?.original, target.content)) throw new Error('Rewrite must preserve the exact target quotation')
  const exchange = (Array.isArray(raw?.ideal_exchange) ? raw.ideal_exchange : []).map(m => ({ role: m?.role, content: stripControlTokens(text(m?.content, 1200)) }))
  if (exchange.length < 2 || exchange.length > 8 || exchange.some((m, i) => !['user', 'character'].includes(m.role) || !m.content || (i > 0 && exchange[i - 1].role === m.role))) throw new Error('Invalid example exchange')
  if (exchange[0].role !== 'user' || !sameQuote(exchange[0].content, improved)) throw new Error('The example must start with the player saying the exact improved rewrite, followed by the character response')
  exchange[0].content = improved
  return { rewrite: { original: target.content, improved, explanation }, ideal_exchange: exchange, _meta: { target_kind: targetKind, message_index: target.idx } }
}
export function preparePatternHistory(rows = []) {
  return (Array.isArray(rows) ? rows : []).flatMap(row => {
    const judgement = row?.judgement ?? row?.ai_feedback
    const categories = groundedCategoryScores(judgement)
    if (!row?.id || !categories) return []
    const observations = (judgement?.observations ?? []).filter(o => o?.kind === 'improvement' && Array.isArray(o.citations) && o.citations.length && typeof o.text === 'string')
    const mode = row?.meta?.session_context?.mode ?? judgement?._meta?.session_context?.mode ?? row?.meta?.mode
    return [{ id: String(row.id), scenario: text(row?.scenario?.title, 160), mode: mode === 'choice' ? 'choice' : 'chat', categories, observations: observations.map(o => ({ text: text(o.text, 350), citations: o.citations })), summary: text(judgement.summary, 650) }]
  }).slice(0, 30)
}
function cleanPatternTag(rawTag) {
  const value = text(rawTag, 70)
  if (!value) return ''
  if (!value.includes('_')) return value
  const spaced = value.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim()
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : ''
}

export function normalizeWeakSpots(raw, history) {
  if (!Array.isArray(raw?.weak_spots)) throw new Error('Invalid practice patterns')
  const valid = new Map(history.map(session => [session.id, session])), seen = new Set()
  return raw.weak_spots.flatMap(spot => {
    const tag = cleanPatternTag(spot?.tag), description = text(spot?.description, 350)
    if (!tag || !description || !['confidence', 'clarity', 'composure', 'social_calibration'].includes(spot.category)) return []
    const ids = [...new Set((Array.isArray(spot.session_ids) ? spot.session_ids : []).filter(id => typeof id === 'string' && valid.has(id)))].filter(id => {
      const session = valid.get(id)
      return session.observations.length > 0 && typeof session.categories[spot.category] === 'number' && session.categories[spot.category] < 70
    })
    if (ids.length < 3 || seen.has(tag.toLowerCase())) return []
    seen.add(tag.toLowerCase())
    return [{ tag, description, category: spot.category, session_ids: ids, sessions_detected: ids.length, rubric_version: RUBRIC_VERSION }]
  }).slice(0, 4)
}

