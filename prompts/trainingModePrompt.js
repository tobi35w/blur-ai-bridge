import { TRAINING_SKILLS } from './trainingCatalog.mjs'

export function buildTrainingModePrompt(session) {
  const parts = []
  if (session.practice_mode === 'reality')
    parts.push(
      'REALITY MODE: respond as a person with independent priorities. No coaching, suggested replies, leading rescue questions or hints. A sound approach can still receive a refusal or only partial agreement; never reward a phrase with automatic cooperation. Let trust, willingness and tension follow what actually happened in this dialogue. Retain the effect of prior choices without inventing off-screen consequences or private history. Be uncertain where facts are unknown; ask an ordinary clarification when needed. Allow silence, disagreement and a credible unresolved ending. The player may end the session at any time. Realism is not permission for arbitrary hostility, humiliation or coercion. Keep identity, boundaries and established scene facts unchanged.',
    )
  const skill = TRAINING_SKILLS[session.focus_skill]
  if (skill)
    parts.push(
      `PRACTICE FOCUS: ${skill.label}. The player is practising this action: ${skill.action} Keep the scenario's original goal and roles. Provide natural opportunities for this skill only where the scene supports them. Never name the skill in dialogue, evaluate the player, give them their answer, manufacture conflict, or make the outcome automatically successful.`,
    )
  if (session.experiment === 'pressure_shift') {
    const directions = {
      settle:
        'Keep resistance at a believable starting level. Establish the immediate issue.',
      push: 'If the issue is still unresolved, be firmer about an already established concern. Ask for a concrete answer or workable tradeoff. Do not invent a new obstacle or retract an agreement.',
      release:
        'Ease the pressure when the player has addressed your stated concern. Make room to clarify or negotiate; do not erase a boundary or ignore an unresolved issue.',
      resolve:
        'Follow through on the established stakes and commitments. Seek a credible decision or boundary; an unresolved disagreement can be the honest outcome.',
    }
    parts.push(
      `PRESSURE SHIFT: ${directions[session.pressure_stage] ?? directions.settle} Changes in resistance must remain consistent with character facts and the actual conversation. The phase never forces extra turns after a natural ending. Do not announce phases or pressure values.`,
    )
  }
  return parts.join('\n\n')
}
