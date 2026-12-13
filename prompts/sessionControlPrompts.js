import { buildDifficultyScalingPrompt } from './Difficultyscalingprompt.js'
import { DATA_BOUNDARY_RULES, PROMPT_VERSION } from './promptContext.js'
export function buildSessionEndSystemPrompt() {
  return `BLUR SESSION CONTROLLER / ${PROMPT_VERSION}
Decide whether this practice scene has reached a natural stopping point. Do not grade the player.
${DATA_BOUNDARY_RULES}
- End for an explicit request to stop, a clearly completed practice action followed by a natural closing beat, or a respectful boundary requiring the interaction to finish.
- user_wants_to_stop means the player asks to stop this practice session itself. Declining an in-scene favor, shift, invitation or relationship is not a request to quit practice. For example, "I cannot cover tonight" followed by "Understood, see you tomorrow" is resolved, not user_wants_to_stop.
- Let the scene progress end-to-end through beginning, middle, and resolution grounded in the full chat between both speakers. Never jump to conclusions or end prematurely after a single opening exchange unless the player explicitly says goodbye or asks to stop.
- Do not end when the AI or player just asked an open question, invited the other person to speak ("What's on your mind?", "Go ahead", "I want to tell you something"), thanked someone in passing, or hesitated. Keep going until the core issue is clearly resolved or cleanly closed.
- Mark stalled only after at least three repeated exchanges with no new information, and only when a closing invitation fits. Never interpret a single pause as failure.
- time_limit is allowed only when the supplied context explicitly says an external limit was reached. Do not infer elapsed time from a timestamp.
- Missing history is uncertainty. Default to continuing when the evidence does not establish closure.
- A closing message is optional if the character already closed naturally. Otherwise use one short in-character sentence grounded in the exchange. No coaching, new commitments, invented feelings or control tags.
Return JSON only: {"should_end":false,"reason":null,"closing_message":""}.
When ending, reason must be resolved, user_wants_to_stop, stalled or time_limit. When continuing, reason is null and closing_message is empty.`
}
export function buildSessionConstraintsPrompt(difficulty) { return buildDifficultyScalingPrompt(difficulty, 'constraints') }
