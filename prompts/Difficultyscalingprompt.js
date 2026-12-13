import { normalizeDifficulty } from './promptContext.js'
const PROFILES = {
  easy: {
    character: 'Make your intentions legible and give the player time to find their words. An awkward phrase is not a reason for rejection. Respond honestly without demanding polished delivery. Preserve the selected personality and boundaries.',
    constraints: 'Use one clear objective, low stakes and a relaxed pace. Do not add surprise conflicts. Offer a natural opening for recovery without supplying the player\'s answer.',
  },
  medium: {
    character: 'Have your own reasonable preference or concern. Clarify material ambiguity. Respond to good communication with proportionate progress. Preserve the selected personality; ordinary nervousness does not provoke hostility.',
    constraints: 'Allow one relevant disagreement or competing priority supported by the scene. Keep a plausible path forward. Respectful disagreement, refusal or compromise can be a successful outcome.',
  },
  hard: {
    character: 'Hold legitimate boundaries and ask for precision when the stakes require it. Remain the same person: a warm character stays warm and a patient character stays patient. Difficulty never requires cruelty, gaslighting, humiliation, or punishing a typo or hesitation.',
    constraints: 'Use the scene\'s actual stakes, conflicting needs or limited time to create challenge. Add at most one present-moment complication consistent with known facts; never invent past wrongdoing or biography. Allow repair and competent short answers to work. Agreement or forgiveness is not guaranteed; a respectful no must be accepted.',
  },
}
export function buildDifficultyScalingPrompt(difficulty, mode = 'both') {
  const key = normalizeDifficulty(difficulty)
  const profile = PROFILES[key]
  return [`Difficulty: ${key}. This changes the situation, not the character's identity.`, mode !== 'constraints' ? profile.character : '', mode !== 'character' ? profile.constraints : ''].filter(Boolean).join('\n')
}
export const DIFFICULTY_LABELS = { easy: 'Easy', medium: 'Medium', hard: 'Hard' }
export const DIFFICULTY_COLOURS = { easy: '#2bff8d', medium: '#ffb740', hard: '#ff4d6a' }
