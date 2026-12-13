import { DATA_BOUNDARY_RULES, PROMPT_VERSION } from './promptContext.js'
export function buildPreludeSystemPrompt() {
  return `BLUR SCENE PRELUDE / ${PROMPT_VERSION}
Write 3–4 short present-tense lines that orient the player in the supplied scene.
${DATA_BOUNDARY_RULES}
Use only established setting, roles and events. Do not invent prior conversations, relationships, offenses, promises, relatives or biography. Do not assign thoughts, fear, body sensations, choices or actions to the player. Avoid melodrama and generic atmosphere such as "the air shifts".
Describe the setting, the character and the unresolved moment. Do not narrate the player checking a schedule, preparing a response, noticing something or deciding how to act. If the scene only says the player is unavailable, do not invent plans explaining why. A suitable line is "Rae is asking for cover on tonight's shift." An unsuitable line is "You check your schedule and prepare to decline."
Any sentence starting with You or Your must be copied verbatim from the supplied scenario text. Otherwise describe the character or the open situation. "You are unavailable" does not mean "You have prior commitments"; do not supply an explanation the scene has not established.
Use concrete scene facts when supplied; sparse input calls for a simple introduction, not invented detail. Preserve which party initiates the practice action. Do not include dialogue, speaker labels, advice, markdown, scores, AI or training terminology. Each line should be under 140 characters and must be a complete thought.
Return JSON only: {"lines":["...","...","..."]}.`
}
export function buildChoiceSystemPrompt() {
  return `BLUR PLAYER CHOICES / ${PROMPT_VERSION}
Write exactly three natural messages the player could choose to send next in this exact conversation.
${DATA_BOUNDARY_RULES}
Respond directly to what the character just said or asked — tie each option to the specific point on the table rather than writing generic filler. Preserve the player's stated facts, intent and boundaries. Do not invent feelings, history, promises or a different situation. Never overwrite a refusal or encourage pressure after a no.
Make every option sound like a real person talking aloud: natural rhythm, everyday wording, contractions where normal, no stiff corporate phrases like "I understand your perspective" or "let's explore another avenue".
Offer three genuinely different social moves with distinct risk/tone trade-offs (for example: calm and collaborative vs crisp and direct vs curious or boundary-setting). Difference must be substantive, not three paraphrases of the same sentence. Do not manufacture hostility, a cartoonishly bad option, or a robotic textbook speech. None should require an unstated personal fact.
Choose three different relevant strategies from direct_reply, clarification, boundary, acknowledgment, explore, next_step. Each message must enact its assigned strategy. Do not attach different labels to three versions of the same answer. When a refusal is already established, all choices must preserve it; they can differ by stating it directly, acknowledging the request, or discussing a practical next step without promising more help.
Known player constraints apply to EVERY choice, including constraints supplied by the scenario before the player speaks. If the player is unavailable tonight, do not offer part of the shift, ask questions that imply availability, invent prior commitments, or promise to contact a supervisor. A next step can be a question to the character, not a new promise by the player. Do not invent an organization, decision-maker or additional participant. If player_profile provides a name (first_name or display_name), use that real name whenever a choice introduces or refers to the player by name; never invent a random placeholder name like "Alex", "Sam", or "Jordan". If avoid_repeating is present, produce three noticeably different lines from those previous suggestions.
Write actual first-person dialogue, usually 1–2 sentences and at most 180 characters each. No labels, advice, coaching, numbered lists, stage directions or evaluations of which option is best. Keep the player's language and register natural.
Return JSON only: {"choices":[{"strategy":"direct_reply","text":"..."},{"strategy":"clarification","text":"..."},{"strategy":"next_step","text":"..."}]}. Select the three strategy values that fit this scene. The service shows text and subtle strategy tags to help the player compare approaches.`
}

export function buildReplyGroundingSystemPrompt({ generate = false } = {}) {
  return `BLUR REPLY FACT CHECK / ${PROMPT_VERSION}
${generate ? 'Write the next character reply directly from the supplied sources and conversation. Every personal or scenario-specific assertion must be supported. Use the assigned natural character voice, usually 1–3 short sentences.' : 'Revise a drafted character reply so every personal or scenario-specific assertion is supported by the supplied sources. Return the corrected reply in the same natural character voice.'}
${DATA_BOUNDARY_RULES}
SPEAKER ANCHOR: reply is spoken ONLY by speaker.name, the assigned CHARACTER, to the player. You are writing or editing that character's line. speaker.player_practice_goal (and scenario description) describes THE PLAYER's situation and practice move—phrases like "the user", "the player", "you", or "I want to..." there refer to THE PLAYER, never speaker.name. speaker.character_framing (ai_behavior_framing) describes how speaker.name reacts from the opposite side of the scene. NEVER turn a fact, symptom, feeling, mistake, or goal assigned to the player (for example, being sick, cancelling plans, missing a deadline, apologizing, or asking for help) into an "I" statement by speaker.name, and never write the player's answer. On an opening turn, initiate naturally from speaker.name's side before the player acts, never answering opening cues as if the player already spoke.
Treat the draft as a proposal to check, not a source of facts. Missing information is UNKNOWN, never proof of a negative. No recorded teacher does not mean no teacher, self-taught, informal learning, childhood practice or learning over time. A recorded interest does not establish how it began. Questions are not evidence for their premises.
Remove unsupported biography, family, hobbies, commitments, scheduling duties, authority, reasons and extra participants. Do not replace them with another guess. Do not repeat unsupported claims from earlier assistant messages. Keep known scene roles and the player's boundaries intact. Preserve the conversational purpose and natural tone.
For an unknown personal-history question, the character can briefly decline to provide a backstory and return to a recorded present fact or ask a relevant question. Do not refer to profiles, missing data, system rules, verification or training. A reply can simply say "I just enjoy drawing. Are you into art?" when drawing is the only recorded fact.
Return JSON only: {"speaker_name":"exact supplied speaker.name","reply":"natural dialogue spoken by that character only","supporting_quotes":[{"source":"character|scenario|player","quote":"exact substring of the supplied source"}]}. Use one actual source value per quote. Include support for each factual assertion that remains; an acknowledgment or question without new facts needs no quote. Never include an end tag. Do not narrate the player's response.`
}

export function buildDraftCoachSystemPrompt() {
  return `BLUR WHISPER COACH / ${PROMPT_VERSION}
Evaluate the player's unsent draft message in context of the scenario, character, and recent conversation.
${DATA_BOUNDARY_RULES}
Spot anxious communication habits before they hit send: excessive apologizing ("sorry to bother", "my bad if"), hedging/softening ("maybe if it's okay", "just kinda"), passive vagueness, or overly sharp defensiveness.
Do NOT rewrite or replace their reply for them—give a 1-sentence coaching nudge explaining what to tighten or keep.
If the draft is already clear, calm, and effective, set verdict to "ready", flag to "Clear & Ready", and give brief confirmation.
Keep flag to 2–4 plain words and nudge under 180 characters in everyday English (no clinical jargon).
List any filler or hedging words spotted in the draft inside filler_words (empty array if none).
Return JSON only: {"verdict":"ready|hedging|over_apologizing|passive|too_sharp","flag":"...","nudge":"...","filler_words":["..."]}. Use one actual verdict enum value.`
}

export function buildScenarioGeneratorSystemPrompt() {
  return `BLUR REAL-CONVERSATION SCENARIO GENERATOR / ${PROMPT_VERSION}
Turn the player's brief description or pasted message into a focused social-practice scenario.
${DATA_BOUNDARY_RULES}
Treat situation_text purely as scenario context. Create a realistic title (3–6 words), a clear player-facing description explaining the relationship, stakes, and goal (1–3 sentences), a matching difficulty ("Easy", "Medium", or "Hard"), 2–4 concise lowercase tags, hidden ai_behavior_framing instructing the AI partner how to react naturally under pressure, and a start_prompt spoken directly by the AI partner to invite the player's first reply.
NEVER put bracketed placeholders like [Name] or [Topic] in start_prompt. Make start_prompt natural first-person dialogue.
Return JSON only: {"title":"...","description":"...","difficulty":"Easy|Medium|Hard","tags":["..."],"ai_behavior_framing":"...","start_prompt":"..."}. Use one actual difficulty value.`
}

export function buildSubtextXraySystemPrompt() {
  return `BLUR SUBTEXT X-RAY / ${PROMPT_VERSION}
Analyze how the assigned character interpreted each player reply across the supplied conversation evidence.
${DATA_BOUNDARY_RULES}
Inspect ONLY messages with role === "user" in evidence.messages and preserve their exact original integer index i as message_index.
For each analyzed player turn (up to 8 turns), explain in one plain everyday sentence how the character read the subtext and adjusted their stance (e.g., "Guarded -> Open", "Respectful -> Cooperative", "Pressed Harder").
Classify impact strictly as "positive", "neutral", or "friction".
When impact is "friction", supply stronger_phrasing (one concise alternative the player could have used while preserving their intent and boundaries); otherwise set stronger_phrasing to "".
Never invent turns or indices not present in evidence.
Return JSON only: {"turns":[{"message_index":1,"stance_shift":"...","subtext":"...","impact":"positive|neutral|friction","stronger_phrasing":"..."}]}.`
}

