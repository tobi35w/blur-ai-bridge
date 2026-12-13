import {
  groundedCategoryScores,
  isEvaluatedJudgement,
} from '../prompts/judgeRules.mjs'
import { normalizeTimeZone } from '../prompts/challengeRules.js'

const lower = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
const tierName = (value) =>
  String(value ?? '').toUpperCase() === 'S'
    ? 'A'
    : String(value ?? '').toUpperCase()
const tierValue = (value) =>
  ({ A: 6, B: 5, C: 4, D: 3, E: 2, F: 1 })[tierName(value)] ?? 0
const unique = (values) => new Set(values.filter(Boolean)).size
const judgement = (row) => row.judgement ?? row.ai_feedback
const tier = (row) => tierName(judgement(row)?.tier ?? row.tier ?? row.ai_tier)
const scenarioId = (row) => row.scenario_id ?? row.meta?.scenario_snapshot?.id
const characterId = (row) =>
  row.character_id ?? row.meta?.character_snapshot?.id
const difficulty = (row) =>
  lower(
    row.meta?.session_context?.difficulty ??
      row.meta?.scenario_snapshot?.difficulty ??
      row.scenario?.difficulty,
  )
const tags = (row) =>
  (row.meta?.scenario_snapshot?.tags ?? row.scenario?.tags ?? [])
    .map(lower)
    .filter(Boolean)
const sameScenario = (left, right) =>
  Boolean(scenarioId(left)) && scenarioId(left) === scenarioId(right)
const category = (row, key) => groundedCategoryScores(judgement(row))?.[key]

const dayFormatters = new Map()
const hourFormatters = new Map()
function getDayFormatter(zone) {
  let formatter = dayFormatters.get(zone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' })
    dayFormatters.set(zone, formatter)
  }
  return formatter
}
function getHourFormatter(zone) {
  let formatter = hourFormatters.get(zone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' })
    hourFormatters.set(zone, formatter)
  }
  return formatter
}
function formatDay(formatter, value) {
  const parts = Object.fromEntries(formatter.formatToParts(new Date(value)).map((part) => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}

export function prepareAchievementContext({
  profile = {},
  stats = {},
  sessions = [],
  joinedAt,
  timeZone = 'UTC',
  now = new Date(),
} = {}) {
  const zone = normalizeTimeZone(timeZone)
  const dayFormatter = getDayFormatter(zone)
  const hourFormatter = getHourFormatter(zone)
  const day = (value) => formatDay(dayFormatter, value)
  const hour = (value) => Number(hourFormatter.format(new Date(value)))
  const assessed = sessions
    .filter(
      (row) =>
        row.completed_at &&
        Number.isFinite(Date.parse(row.completed_at)) &&
        (isEvaluatedJudgement(judgement(row)) ||
          (!judgement(row) &&
            Number.isFinite(row.ai_score) &&
            row.ai_score >= 0 &&
            row.ai_score <= 100 &&
            tierValue(tier(row)) > 0)),
    )
    .sort(
      (a, b) =>
        Date.parse(a.completed_at) - Date.parse(b.completed_at) ||
        String(a.id ?? '').localeCompare(String(b.id ?? '')),
    )
  return {
    _prepared: true,
    profile,
    stats,
    sessions,
    joinedAt,
    timeZone: zone,
    now,
    _zone: zone,
    _day: day,
    _hour: hour,
    _assessed: assessed,
  }
}

export function achievementEligible(condition, context = {}) {
  const prepared = context?._prepared ? context : prepareAchievementContext(context)
  const {
    profile = {},
    stats = {},
    sessions = [],
    joinedAt,
    now = new Date(),
    _day: day,
    _hour: hour,
    _assessed: assessed,
  } = prepared
  const rule = condition ?? {},
    target = Number(rule.value),
    count = Math.max(1, Number(rule.count ?? 1))
  const countWhere = (predicate) => assessed.filter(predicate).length
  const matchesTag = (row, tag) => tags(row).includes(lower(tag))
  switch (rule.type) {
    case 'subscriber_sessions':
      return countWhere((row) => ['free', 'pro', 'premium', 'max'].includes(row.meta?.access_context?.tier)) >= target
    case 'first_message_sent':
      return sessions.some((row) =>
        (row.messages ?? []).some(
          (message) =>
            message.role === 'user' &&
            String(message.content ?? message.text ?? '').trim(),
        ),
      )
    case 'first_judged_session':
      return assessed.length > 0
    case 'session_count':
      return (
        Math.max(assessed.length, Number(stats.total_sessions ?? 0)) >= target
      )
    case 'score_gte':
      return (
        countWhere(
          (row) => Number(judgement(row)?.score ?? row.ai_score) >= target,
        ) >= count
      )
    case 'tier':
      return countWhere((row) => tier(row) === tierName(rule.value)) >= count
    case 'level':
      return Number(profile.level) >= target
    case 'total_xp':
      return Number(profile.exp) >= target
    case 'streak_days':
      return (
        Math.max(
          Number(stats.streak_best ?? 0),
          Number(stats.streak_days ?? 0),
        ) >= target
      )
    case 'onboarding_done':
      return profile.onboarding_done === true
    case 'onboarding_done_and_level':
      return (
        profile.onboarding_done === true &&
        Number(profile.level) >= Number(rule.level)
      )
    case 'days_since_signup':
      return (
        Number.isFinite(Date.parse(joinedAt)) &&
        (Date.parse(day(now)) - Date.parse(day(joinedAt))) / 86400000 >= target
      )
    case 'unique_characters':
      return unique(assessed.map(characterId)) >= target
    case 'unique_scenario_types':
      return unique(assessed.flatMap(tags)) >= target
    case 'a_tier_unique_scenario_types':
      return (
        unique(assessed.filter((row) => tier(row) === 'A').flatMap(tags)) >=
        target
      )
    case 'difficulty_completed':
      return countWhere((row) => difficulty(row) === lower(rule.value)) > 0
    case 'difficulty_completed_count':
      return countWhere((row) => difficulty(row) === lower(rule.value)) >= count
    case 'hard_scenario_completed_no_quit':
      return (
        countWhere(
          (row) =>
            difficulty(row) === 'hard' &&
            ['resolved', 'turn_limit'].includes(row.meta?.completion_reason),
        ) > 0
      )
    case 'scenario_tag':
      return countWhere((row) => matchesTag(row, rule.value)) >= count
    case 'scenario_tag_min_tier':
      return (
        countWhere(
          (row) =>
            matchesTag(row, rule.tag) &&
            tierValue(tier(row)) >= tierValue(rule.tier),
        ) > 0
      )
    case 'difficulty_tag_tier':
      return (
        countWhere(
          (row) =>
            difficulty(row) === lower(rule.difficulty) &&
            matchesTag(row, rule.tag) &&
            tierValue(tier(row)) >= tierValue(rule.tier),
        ) > 0
      )
    case 'scenario_tag_avg_tier': {
      const rows = assessed.filter((row) => matchesTag(row, rule.tag))
      return (
        rows.length >= count &&
        rows.reduce((sum, row) => sum + tierValue(tier(row)), 0) /
          rows.length >=
          tierValue(rule.min_tier)
      )
    }
    case 'high_strictness_char_min_tier':
      return (
        countWhere(
          (row) =>
            Number(
              row.meta?.character_snapshot?.strictness ??
                row.character?.strictness,
            ) >= 70 && tierValue(tier(row)) >= tierValue(rule.tier),
        ) > 0
      )
    case 'category_score_gte':
      return countWhere((row) => category(row, rule.category) >= target) > 0
    case 'composure_score_gte_consecutive': {
      let run = 0
      for (const row of assessed) {
        run = category(row, 'composure') >= target ? run + 1 : 0
        if (run >= count) return true
      }
      return false
    }
    case 'min_exchanges':
      return (
        countWhere(
          (row) =>
            (row.messages ?? []).filter((message) => message.role === 'user')
              .length >= target,
        ) > 0
      )
    case 'scenario_replayed':
      return assessed.some((row, index) =>
        assessed
          .slice(0, index)
          .some((previous) => sameScenario(previous, row)),
      )
    case 'all_difficulties_one_scenario':
      return assessed.some((row) =>
        ['easy', 'medium', 'hard'].every((level) =>
          assessed.some(
            (other) => sameScenario(row, other) && difficulty(other) === level,
          ),
        ),
      )
    case 'scenario_improvement':
      return assessed.some(
        (row, index) =>
          tierValue(tier(row)) >= tierValue(rule.to_tier) &&
          assessed
            .slice(0, index)
            .some(
              (previous) =>
                sameScenario(previous, row) &&
                tierValue(tier(previous)) <= tierValue(rule.from_tier),
            ),
      )
    case 'tier_then_return':
      return assessed.some(
        (row, index) =>
          index < assessed.length - 1 && tier(row) === tierName(rule.tier),
      )
    case 'session_next_day_after_low_tier':
      return assessed.some((row, index) =>
        assessed
          .slice(0, index)
          .some(
            (previous) =>
              tierValue(tier(previous)) <= 3 &&
              (Date.parse(day(row.completed_at)) -
                Date.parse(day(previous.completed_at))) /
                86400000 ===
                1,
          ),
      )
    case 'sessions_in_day':
    case 'sessions_in_week': {
      const counts = new Map()
      for (const row of assessed) {
        let key = day(row.completed_at)
        if (rule.type === 'sessions_in_week') {
          const date = new Date(key + 'T12:00:00Z')
          date.setUTCDate(date.getUTCDate() - date.getUTCDay())
          key = date.toISOString().slice(0, 10)
        }
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
      return [...counts.values()].some((total) => total >= target)
    }
    case 'session_hour_before':
    case 'session_hour_after':
      return (
        countWhere((row) => {
          const h = hour(row.completed_at)
          return rule.type === 'session_hour_before'
            ? h < target
            : h >= target
        }) > 0
      )
    default:
      return false
  }
}
