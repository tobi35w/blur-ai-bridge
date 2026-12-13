import { PROMPT_VERSION, normalizeDialogue, text } from './promptContext.js'
export const RUBRIC_VERSION = 'evidence-v2'
export const CATEGORY_KEYS = ['confidence', 'clarity', 'composure', 'social_calibration']
export const SCORE_WEIGHTS = { goal: 0.4, clarity: 0.2, social_calibration: 0.2, confidence: 0.1, composure: 0.1 }
export function clampNum(value, min, max) { const n = Number(value); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : min }
export function tierFromScore(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) return null
  return score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 50 ? 'C' : score >= 35 ? 'D' : score >= 15 ? 'E' : 'F'
}
export function xpFromTier(tier) { return ({ A: 60, B: 50, C: 40, D: 30, E: 20, F: 0 })[tier] ?? 0 }
export function isEvaluatedJudgement(result) {
  return (result?.status == null || result.status === 'evaluated') && result?._fallback !== true && typeof result?.score === 'number' && Number.isFinite(result.score) && result.score >= 0 && result.score <= 100 && ['A', 'B', 'C', 'D', 'E', 'F', 'S'].includes(result?.tier)
}
export function buildUnratedJudgement({ messages = [], status, sourceError } = {}) {
  const hasPlayer = normalizeDialogue(messages).some(m => m.role === 'user')
  const state = !hasPlayer || status === 'insufficient_evidence' ? 'insufficient_evidence' : 'unavailable'
  return {
    status: state, rubric_version: RUBRIC_VERSION, score: null, tier: null, xp: 0, xp_awarded: 0,
    summary: state === 'insufficient_evidence' ? 'There is not enough evidence to assess this attempt. A short successful exchange can still count; a longer conversation is not required.' : 'Your conversation is saved. An assessment is temporarily unavailable. Retry to get feedback on this session.',
    reasons: [], reason_citations: [], observations: [], tips: [], categories: {}, category_citations: {},
    goal: { status: 'unclear', score: null, why: '', citations: [] }, improvement_target: null,
    confidence: 0, flags: { unsafe: false, rude: false }, _fallback: state === 'unavailable',
    _meta: { prompt_version: PROMPT_VERSION, ...(sourceError ? { assessment_error: 'assessment_unavailable' } : {}) },
  }
}
export function recomputeTierAndXp(result) {
  const unsafe = result?.flags?.unsafe === true
  if (!unsafe && (result?.score == null || ['unavailable', 'insufficient_evidence'].includes(result?.status))) return { ...result, score: null, tier: null, xp: 0, xp_awarded: 0 }
  const score = unsafe ? 0 : Math.round(clampNum(result?.score, 0, 100))
  const tier = tierFromScore(score)
  return { ...result, score, tier, xp: xpFromTier(tier), xp_awarded: xpFromTier(tier), flags: { unsafe, rude: result?.flags?.rude === true } }
}
// Compatibility exports now enforce invariants only. Words, brevity and message count never override an assessment.
export function applyDeterministicJudgeRules({ result, messages = [] }) {
  if (!normalizeDialogue(messages).some(m => m.role === 'user')) return buildUnratedJudgement({ messages, status: 'insufficient_evidence' })
  return recomputeTierAndXp(result)
}
export const applyJudgeConsistencyClamps = applyDeterministicJudgeRules
export function getScenarioType(scenario = {}) {
  const setting = `${scenario?.title ?? ''} ${scenario?.description ?? ''}`.toLowerCase()
  if (/\b(apolog(?:y|ize|ise|izing|ising)|sorry|making amends)\b/.test(setting)) return 'apology'
  if (/\b(boundar(?:y|ies)|declin(?:e|ing)|say(?:ing)? no|refus(?:e|ing|al))\b/.test(setting)) return 'boundary'
  if (/\b(romantic|approach(?:ing)?|flirt(?:ing)?|ask(?:ing)? (?:someone )?out|stranger)\b/.test(setting)) return 'approach'
  return 'generic'
}
export function extractUserSignals(messages = []) {
  const userMsgs = normalizeDialogue(messages).filter(m => m.role === 'user')
  const userTexts = userMsgs.map(m => m.content)
  const combined = userTexts.join(' ').toLowerCase().replace(/[’‘]/g, "'")
  return { userMsgs, userTexts,
    hasApology: /\b(sorry|apolog(?:y|ize|ise|ized|ised|izing|ising)|my bad)\b/.test(combined),
    hasBoundaryNo: /\b(no\b|i (?:can't|cannot|won't|am not comfortable)|that (?:doesn't|does not) work for me)\b/.test(combined),
    asksQuestion: /\?/.test(combined),
  }
}
function rating(value) { return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value) : null }
export function normalizeJudgeResult(raw, { messages = [], evidence } = {}) {
  const dialogue = normalizeDialogue(messages)
  if (!dialogue.some(m => m.role === 'user')) return buildUnratedJudgement({ messages, status: 'insufficient_evidence' })
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid judge object')
  if (!['evaluated', 'insufficient_evidence'].includes(raw.status)) throw new Error('Invalid assessment status')
  const seen = evidence?.messages ?? dialogue.map(m => ({ i: m.idx, role: m.role, text: m.content }))
  const allowed = new Map(seen.map(m => [m.i, m]))
  const citationIndex = value => {
    if (Number.isInteger(value)) return value
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const index = value.i ?? value.message_index
    if (!Number.isInteger(index) || !allowed.has(index)) return null
    // Some providers return richer citations despite the integer-only contract.
    // Accept equivalent indices only when any supplied quote is real evidence.
    const quote = value.text ?? value.quote
    if (quote != null) {
      const normalize = source => String(source).normalize('NFKC').replace(/\s+/g, ' ').trim()
      if (typeof quote !== 'string' || !quote.trim() || !normalize(allowed.get(index).text).includes(normalize(quote))) return null
    }
    return index
  }
  const cite = (values) => {
    const out = [...new Set((Array.isArray(values) ? values : []).map(citationIndex).filter(n => Number.isInteger(n) && allowed.has(n)))].slice(0, 4)
    return out.some(i => allowed.get(i).role === 'user') ? out : []
  }
  const observations = (Array.isArray(raw.observations) ? raw.observations : []).map(o => ({ kind: ['strength', 'improvement', 'neutral'].includes(o?.kind) ? o.kind : 'neutral', text: text(o?.text, 350), citations: cite(o?.citations) })).filter(o => o.text && o.citations.length).slice(0, 5)
  const tips = observations.some(o => o.kind === 'improvement') ? (Array.isArray(raw.tips) ? raw.tips : []).map(t => text(t, 220)).filter(Boolean).slice(0, 3) : []
  const summary = text(raw.summary, 650)
  const flags = { unsafe: raw.flags?.unsafe === true, rude: raw.flags?.rude === true }
  if (raw.status === 'insufficient_evidence' && !flags.unsafe) {
    return { ...buildUnratedJudgement({ messages, status: 'insufficient_evidence' }), summary: summary || 'The available conversation does not establish the outcome clearly enough for a grade.', observations, reasons: observations.map(o => o.text), reason_citations: observations.map(o => o.citations), tips }
  }
  if (!summary || !observations.length) throw new Error('Judge feedback requires cited observations')
  const goalCitations = cite(raw.goal?.citations)
  const goalScore = rating(raw.goal?.score)
  if (!['achieved', 'partially_achieved', 'not_achieved'].includes(raw.goal?.status) || goalScore == null || !goalCitations.length) throw new Error('Judge goal requires an outcome, score and evidence')
  const categories = {}, category_citations = {}
  for (const key of CATEGORY_KEYS) {
    const citations = cite(raw.category_citations?.[key])
    const value = rating(raw.categories?.[key])
    categories[key] = citations.length ? value : null
    category_citations[key] = value != null && citations.length ? citations : []
  }
  const available = Object.entries(SCORE_WEIGHTS).map(([key, weight]) => ({ value: key === 'goal' ? goalScore : categories[key], weight })).filter(row => row.value != null)
  if (available.length < 2) throw new Error('Judge requires at least one evidenced communication dimension')
  const score = Math.round(available.reduce((n, row) => n + row.value * row.weight, 0) / available.reduce((n, row) => n + row.weight, 0))
  const target = raw.improvement_target
  const improvementTarget = Number.isInteger(target?.message_index) && allowed.get(target.message_index)?.role === 'user' && observations.some(o => o.kind === 'improvement' && o.citations.includes(target.message_index)) && text(target.focus, 220)
    ? { message_index: target.message_index, focus: text(target.focus, 220) } : null
  const coverage = evidence?.total_messages ? seen.length / evidence.total_messages : 1
  return recomputeTierAndXp({
    status: 'evaluated', rubric_version: RUBRIC_VERSION, score, summary, flags,
    goal: { status: raw.goal.status, score: goalScore, why: text(raw.goal.why, 350), citations: goalCitations },
    categories, category_citations, observations, reasons: observations.map(o => o.text), reason_citations: observations.map(o => o.citations), tips,
    improvement_target: improvementTarget,
    confidence: Math.min(coverage, typeof raw.confidence === 'number' ? clampNum(raw.confidence, 0, 1) : 0.5),
    _meta: { prompt_version: PROMPT_VERSION, score_weights: SCORE_WEIGHTS, evidence: { total_messages: evidence?.total_messages ?? dialogue.length, included_indices: seen.map(m => m.i), user_indices: seen.filter(m => m.role === 'user').map(m => m.i), omitted_messages: evidence?.omitted_messages ?? 0, truncated_indices: seen.filter(m => m.truncated).map(m => m.i) } },
  })
}
export function groundedCategoryScores(judgement) {
  if (judgement?.rubric_version !== RUBRIC_VERSION || judgement.status !== 'evaluated') return null
  const entries = CATEGORY_KEYS.flatMap(key => {
    const score = rating(judgement.categories?.[key])
    return score != null && Array.isArray(judgement.category_citations?.[key]) && judgement.category_citations[key].length ? [[key, score]] : []
  })
  return entries.length ? Object.fromEntries(entries) : null
}
