import { createHash } from 'node:crypto'
import {
  groundedCategoryScores,
  isEvaluatedJudgement,
  RUBRIC_VERSION,
} from '../prompts/judgeRules.mjs'
import { TRAINING_SKILLS, roadmapStages } from '../prompts/trainingCatalog.mjs'

const mean = (values) =>
  values.length
    ? Math.round(values.reduce((a, b) => a + b, 0) / values.length)
    : null
const validDate = (value) =>
  typeof value === 'string' && Number.isFinite(Date.parse(value))
export const trainingSignature = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function assessedSessions(rows = []) {
  const seen = new Set()
  return rows
    .filter((row) => {
      if (!row?.id || seen.has(row.id) || !validDate(row.completed_at))
        return false
      seen.add(row.id)
      return (
        isEvaluatedJudgement(row.judgement) &&
        row.judgement.rubric_version === RUBRIC_VERSION
      )
    })
    .map((row) => ({
      ...row,
      categories: groundedCategoryScores(row.judgement) ?? {},
    }))
}
export function skillSummary(rows) {
  return Object.entries(TRAINING_SKILLS).map(([id, skill]) => {
    const samples = rows.filter(
      (row) => typeof row.categories?.[id] === 'number',
    )
    return {
      id,
      label: skill.label,
      score: mean(samples.map((row) => row.categories[id])),
      samples: samples.length,
    }
  })
}
export function recommendFocus(rows) {
  const eligible = skillSummary(rows)
    .filter((skill) => skill.samples >= 3)
    .sort((a, b) => a.score - b.score || a.id.localeCompare(b.id))
  return eligible[0]
    ? { ...eligible[0], action: TRAINING_SKILLS[eligible[0].id].action }
    : null
}
export function buildPatternInsight(rows, limit = 5) {
  const recent = assessedSessions(rows)
    .filter((row) => Object.keys(row.categories).length)
    .sort(
      (a, b) =>
        Date.parse(b.completed_at) - Date.parse(a.completed_at) ||
        b.id.localeCompare(a.id),
    )
    .slice(0, limit)
  const summary = skillSummary(recent).filter((skill) => skill.samples > 0)
  const ordered = [...summary].sort(
    (a, b) => a.score - b.score || a.id.localeCompare(b.id),
  )
  const composites = recent.map(
    (row) =>
      Object.values(row.categories).reduce((a, b) => a + b, 0) /
      Object.keys(row.categories).length,
  )
  const average = composites.length
    ? composites.reduce((a, b) => a + b, 0) / composites.length
    : 0
  const deviation = composites.length
    ? Math.sqrt(
        composites.reduce((sum, value) => sum + (value - average) ** 2, 0) /
          composites.length,
      )
    : 0
  const focus = recommendFocus(recent)
  const project = (skill) =>
    skill ? { key: skill.id, score: skill.score } : null
  return {
    has_data: recent.length > 0,
    limit,
    sample_count: recent.length,
    averages: Object.fromEntries(
      summary.map((skill) => [skill.id, skill.score]),
    ),
    strongest: project(ordered.at(-1)),
    weakest: project(ordered[0]),
    focus:
      focus && focus.score < 70
        ? {
            focus_key: focus.id,
            focus_score: focus.score,
            suggestion: focus.action,
          }
        : null,
    stability_index:
      recent.length < 3 ? null : Math.max(0, Math.round(100 - deviation * 2.5)),
    volatility: recent.length ? Math.round(deviation) : null,
    volatility_label:
      recent.length < 3
        ? 'Calibrating'
        : deviation <= 8
          ? 'Low'
          : deviation <= 15
            ? 'Moderate'
            : 'High',
    sessions: recent.map((row) => ({
      id: row.id,
      created_at: row.completed_at,
      tier: row.judgement.tier,
      scenario_id: row.scenario_id,
    })),
  }
}
function weekSummary(rows, timezone) {
  const reviewed = assessedSessions(rows)
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  return {
    conversations: rows.length,
    assessed: reviewed.length,
    pending_or_unrated: rows.length - reviewed.length,
    active_days: new Set(
      rows
        .filter((row) => validDate(row.completed_at))
        .map((row) => date.format(new Date(row.completed_at))),
    ).size,
    xp: rows.reduce(
      (total, row) => total + Math.max(0, Number(row.xp_awarded) || 0),
      0,
    ),
    score: mean(reviewed.map((row) => row.judgement.score)),
    skills: skillSummary(reviewed),
    reality_sessions: rows.filter(
      (row) => row.context?.practice_mode === 'reality',
    ).length,
    guided_sessions: rows.filter((row) => row.context?.mode === 'choice')
      .length,
  }
}
export function buildWeeklyReport(source) {
  const start = Date.parse(source.period_start),
    end = Date.parse(source.period_end),
    now = Date.parse(source.now)
  if (![start, end, now].every(Number.isFinite) || end <= start)
    throw new Error('Invalid report period')
  const unique = [
    ...new Map(
      (source.rows ?? [])
        .filter((row) => row?.id && validDate(row.completed_at))
        .map((row) => [row.id, row]),
    ).values(),
  ]
  const currentRows = unique.filter(
    (row) =>
      Date.parse(row.completed_at) >= start &&
      Date.parse(row.completed_at) < end &&
      Date.parse(row.completed_at) <= now,
  )
  const previousRows = unique.filter(
    (row) => Date.parse(row.completed_at) < start,
  )
  const current = weekSummary(currentRows, source.timezone),
    previous = weekSummary(previousRows, source.timezone)
  const reviewed = assessedSessions(currentRows)
  const focus = recommendFocus(reviewed)
  const comparable =
    now >= end && current.assessed >= 3 && previous.assessed >= 3
  const skills = current.skills.map((skill) => {
    const before = previous.skills.find(
      (candidate) => candidate.id === skill.id,
    )
    return {
      ...skill,
      previous_score: before.score,
      delta:
        comparable && skill.samples >= 3 && before.samples >= 3
          ? skill.score - before.score
          : null,
    }
  })
  const strongest =
    skills
      .filter((skill) => skill.samples >= 3)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))[0] ?? null
  const sorted = [...reviewed].sort(
    (a, b) => Date.parse(b.completed_at) - Date.parse(a.completed_at),
  )
  return {
    version: 1,
    week_start: source.week_start,
    period_start: source.period_start,
    period_end: source.period_end,
    timezone: source.timezone,
    status: now < end ? 'in_progress' : 'complete',
    ...current,
    skills,
    previous: { assessed: previous.assessed, score: previous.score },
    score_delta: comparable ? current.score - previous.score : null,
    strongest,
    focus,
    next_action:
      focus?.action ??
      (reviewed.length < 3
        ? null
        : 'Keep practising across different situations to broaden the available evidence.'),
    evidence: sorted
      .slice(0, 12)
      .map((row) => ({
        id: row.id,
        title: row.title,
        completed_at: row.completed_at,
        score: row.judgement.score,
        summary: row.judgement.summary,
      })),
  }
}

export function buildRoadmap(program, rows = []) {
  const stages = roadmapStages(program.track, program.focus)
  const reviewed = assessedSessions(rows).sort(
    (a, b) =>
      Date.parse(a.completed_at) - Date.parse(b.completed_at) ||
      a.id.localeCompare(b.id),
  )
  const difficulty = { easy: 0, medium: 1, hard: 2 }
  let unlocked = true,
    after = Date.parse(program.created_at)
  const steps = stages.map((stage, index) => {
    const eligible = unlocked
      ? reviewed.filter(
          (row) =>
            row.context?.roadmap_id === program.id &&
            row.context?.roadmap_step === index &&
            Date.parse(row.created_at) >= after &&
            row.categories[program.focus] >= stage.score &&
            difficulty[String(row.difficulty).toLowerCase()] >=
              difficulty[stage.difficulty] &&
            (stage.guided || row.context?.mode !== 'choice') &&
            (stage.mode !== 'reality' ||
              row.context?.practice_mode === 'reality') &&
            row.scenario_id,
        )
      : []
    const scenes = new Set()
    let completedAt = null,
      counted = 0
    for (const row of eligible) {
      counted++
      scenes.add(row.scenario_id)
      if (counted >= stage.sessions && scenes.size >= stage.scenes) {
        completedAt = row.completed_at
        break
      }
    }
    const step = {
      ...stage,
      index,
      status: !unlocked ? 'locked' : completedAt ? 'complete' : 'active',
      completed_at: completedAt,
      completed_sessions: Math.min(counted, stage.sessions),
      completed_scenes: Math.min(scenes.size, stage.scenes),
      evidence: eligible
        .slice(0, counted)
        .map((row) => ({
          id: row.id,
          title: row.title,
          score: row.categories[program.focus],
        })),
    }
    if (completedAt) after = Date.parse(completedAt)
    else unlocked = false
    return step
  })
  const currentStep = steps.find((step) => step.status === 'active') ?? null
  const current = skillSummary(
    reviewed.filter((row) => row.context?.roadmap_id === program.id),
  ).find((skill) => skill.id === program.focus)
  return {
    ...program,
    skill: TRAINING_SKILLS[program.focus],
    steps,
    current_step: currentStep,
    completed_steps: steps.filter((step) => step.status === 'complete').length,
    complete: !currentStep && steps.every((step) => step.status === 'complete'),
    current_score: current.score,
    current_samples: current.samples,
  }
}

export function practicePressure(context, userTurns) {
  if (context.experiment !== 'pressure_shift') return { ...context }
  const stage =
    userTurns < 3
      ? 'settle'
      : userTurns < 6
        ? 'push'
        : userTurns < 9
          ? 'release'
          : 'resolve'
  const pressure = { settle: 40, push: 80, release: 45, resolve: 65 }[stage]
  return { ...context, pressure, pressure_stage: stage }
}
