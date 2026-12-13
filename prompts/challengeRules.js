export function normalizeTimeZone(value) {
  try { const zone = String(value || 'UTC'); new Intl.DateTimeFormat('en', { timeZone: zone }).format(); return zone }
  catch { return 'UTC' }
}
function dateFormatter(zone) { return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }) }
function dateText(formatter, value) {
  const parts = Object.fromEntries(formatter.formatToParts(value).map(part => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}
export function dateInTimeZone(value, zone = 'UTC') { return dateText(dateFormatter(normalizeTimeZone(zone)), value) }
function addDays(date, count) { const value = new Date(`${date}T00:00:00Z`); value.setUTCDate(value.getUTCDate() + count); return value.toISOString().slice(0, 10) }
export function startOfZonedDate(date, zone = 'UTC') {
  const midnight = Date.parse(`${date}T00:00:00Z`)
  if (!Number.isFinite(midnight)) throw new Error('Invalid period date')
  const formatter = dateFormatter(normalizeTimeZone(zone))
  let low = midnight - 36 * 3600000, high = midnight + 36 * 3600000
  // Find the first instant of this local date, including DST changes at midnight.
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2)
    if (dateText(formatter, new Date(mid)) < date) low = mid
    else high = mid
  }
  return new Date(high).toISOString()
}
export function challengePeriods(now = new Date(), zone = 'UTC') {
  const timeZone = normalizeTimeZone(zone), today = dateInTimeZone(now, timeZone)
  const day = new Date(`${today}T00:00:00Z`).getUTCDay()
  const weekStart = addDays(today, -day), legacyWeekStart = addDays(today, day === 0 ? -6 : 1 - day)
  return {
    today, weekStart, legacyWeekStart, timeZone,
    daily: { period_start: today, starts_at: startOfZonedDate(today, timeZone), expires_at: startOfZonedDate(addDays(today, 1), timeZone) },
    weekly: { period_start: weekStart, starts_at: startOfZonedDate(weekStart, timeZone), expires_at: startOfZonedDate(addDays(weekStart, 7), timeZone) },
  }
}
const TYPES = new Set(['sessions', 'xp', 'tier', 'difficulty', 'streak', 'new_scenario', 'scenario_variety'])
const group = type => ['new_scenario', 'scenario_variety'].includes(type) ? 'novelty' : type
export function requiredChallengeDifficulty(template = {}) {
  const explicit = String(template.required_difficulty ?? template.meta?.required_difficulty ?? '').trim().toLowerCase()
  const named = [...new Set(`${template.title ?? ''} ${template.description ?? ''}`.toLowerCase().match(/\b(?:easy|medium|hard)\b/g) ?? [])]
  if (explicit) return ['easy', 'medium', 'hard'].includes(explicit) && named.every(value => value === explicit) ? explicit : null
  return named.length === 1 ? named[0] : null
}
export function validChallengeTemplates(rows = []) {
  const seen = new Set()
  return rows.filter(row => {
    if (!row || !row.code || seen.has(row.code) || !['daily', 'weekly'].includes(row.period) || !TYPES.has(row.type) || typeof row.title !== 'string' || typeof row.description !== 'string') return false
    if (row.type === 'difficulty' && !requiredChallengeDifficulty(row)) return false
    const values = [row.target_min, row.target_max, row.xp_reward_min, row.xp_reward_max]
    if (!values.every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) || row.target_min < 1 || row.target_max < row.target_min || row.xp_reward_max < row.xp_reward_min) return false
    seen.add(row.code); return true
  })
}
const bounded = (value, min, max) => Math.max(min, Math.min(max, Math.round(typeof value === 'number' && Number.isFinite(value) ? value : min)))
export function buildMissingChallenges({ proposals = {}, templates, existing = [], periods, userId, now = new Date(), hasUnseenScenarios = false }) {
  const library = validChallengeTemplates(templates), rows = []
  for (const [period, count] of [['daily', 3], ['weekly', 1]]) {
    const current = existing.filter(row => (row.period_type ?? row.period) === period)
    const usedCodes = new Set(current.map(row => row.template_code)), usedGroups = new Set(current.map(row => group(row.type)))
    const occupied = new Set(current.map(row => row.slot))
    const candidates = [...(Array.isArray(proposals[period]) ? proposals[period] : []), ...library.filter(t => t.period === period).map(t => ({ template_code: t.code }))]
    for (let slot = 0; slot < count; slot += 1) {
      if (occupied.has(slot) || (period === 'weekly' && current.length)) continue
      const candidate = candidates.find(value => {
        const template = library.find(t => t.period === period && t.code === value?.template_code)
        return template && !usedCodes.has(template.code) && !usedGroups.has(group(template.type)) && (template.type !== 'new_scenario' || hasUnseenScenarios)
      })
      if (!candidate) throw Object.assign(new Error(`Not enough distinct ${period} challenge templates to fill the current period`), { code: 'INSUFFICIENT_TEMPLATES' })
      const template = library.find(t => t.code === candidate.template_code)
      const target = bounded(candidate.target, template.target_min, template.target_max)
      const xp = bounded(candidate.xp_reward, template.xp_reward_min, template.xp_reward_max)
      const requiredDifficulty = template.type === 'difficulty' ? requiredChallengeDifficulty(template) : null
      const difficultyLabel = requiredDifficulty ? requiredDifficulty[0].toUpperCase() + requiredDifficulty.slice(1) : period === 'daily' ? 'Easy' : 'Medium'
      const render = value => value.replaceAll('{{target}}', String(target)).replaceAll('{{difficulty}}', difficultyLabel)
      usedCodes.add(template.code); usedGroups.add(group(template.type))
      rows.push({
        user_id: userId, template_code: template.code, period, period_type: period, period_start: periods[period].period_start, slot,
        title: render(template.title), description: render(template.description),
        type: template.type, category: template.type, target, xp_reward: xp, progress: 0, completed: false, claimed: false, status: 'pending',
        expires_at: periods[period].expires_at, assigned_at: now.toISOString(), difficulty: difficultyLabel,
        meta: { source: 'template-v2', time_zone: periods.timeZone, starts_at: periods[period].starts_at, ...(requiredDifficulty ? { required_difficulty: requiredDifficulty } : {}) },
      })
    }
  }
  return rows
}
