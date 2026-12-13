import { DATA_BOUNDARY_RULES, PROMPT_VERSION, dataBlock } from './promptContext.js'
export function buildChallengeSystemPrompt() {
  return `BLUR PRACTICE CHALLENGES / ${PROMPT_VERSION}
Select attainable practice goals from the supplied template library.
${DATA_BOUNDARY_RULES}
Fill only the listed missing slots. Preserve every existing challenge and its progress.
Use a real template_code for the correct period, with target and xp_reward inside its specified integer ranges. Do not invent goal types, outcomes, rewards, requirements, or expiry dates.
Daily goals must use distinct types; new_scenario and scenario_variety overlap and count as one type. Never repeat a template within a period. Use new_scenario only when the data confirms an unseen scenario is available.
Start conservatively when history is sparse. A streak alone does not prove skill or readiness for harder tasks. Use only verified patterns; never invent a weakness. Goals measure app activity, not a diagnosis or guaranteed real-world improvement.
Return only JSON: {"daily":[{"template_code":"...","target":1,"xp_reward":30}],"weekly":[{"template_code":"...","target":3,"xp_reward":80}]}.
Choose enough valid items for the missing slots. The service owns titles, descriptions, types and expiration.`
}
export const buildGenerateChallengesPrompt = buildChallengeSystemPrompt
export const buildChallengeInput = input => dataBlock('CHALLENGE INPUT', input)
