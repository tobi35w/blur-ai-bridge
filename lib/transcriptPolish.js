const POLISH_SYSTEM_PROMPT = `You clean up live speech-to-text transcripts from a user practicing a social or professional conversation.

Rules:
1. Fix speech-to-text mishearings, phonetic errors, and mispronunciations using the supplied scene context (scenario, character, and partner's last message).
2. Remove stutters, false starts, accidental word repetitions, and awkward spoken fragments, and reconstruct broken grammar into natural, clear English sentences.
3. Preserve the speaker's exact intent, meaning, facts, and tone — never invent new details, add extra arguments, soften or harden their stance, or reply in character.
4. Output ONLY the cleaned transcript text. No quotes, no explanations, no labels.`

function countWords(value) {
  return String(value ?? '').trim().split(/\s+/).filter(Boolean).length
}

function stripOuterQuotes(value) {
  const trimmed = String(value ?? '').trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

export function createTranscriptPolisher({
  complete,
  model,
  timeoutMs = 4500,
} = {}) {
  const cleanTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 1000
    ? Math.floor(Number(timeoutMs))
    : 4500

  const polish = async ({ text, context = {} } = {}) => {
    const original = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 2000)
    if (!original || countWords(original) < 2 || typeof complete !== 'function') {
      return { text: original, polished: false }
    }

    const contextLines = []
    if (context?.scenarioTitle) {
      contextLines.push(`Scenario: ${String(context.scenarioTitle).trim().slice(0, 140)}`)
    }
    if (context?.scenarioDescription) {
      contextLines.push(`Setting: ${String(context.scenarioDescription).trim().slice(0, 320)}`)
    }
    if (context?.characterName) {
      contextLines.push(`Speaking to: ${String(context.characterName).trim().slice(0, 80)}`)
    }
    if (context?.lastPartnerMessage) {
      contextLines.push(
        `Partner just said: ${String(context.lastPartnerMessage).trim().slice(0, 260)}`,
      )
    }

    const userMessage = [
      contextLines.length ? `Scene context:\n${contextLines.join('\n')}` : '',
      `Raw speech transcript:\n${original}`,
    ]
      .filter(Boolean)
      .join('\n\n')

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), cleanTimeout)

    try {
      const response = await complete({
        model,
        messages: [
          { role: 'system', content: POLISH_SYSTEM_PROMPT },
          { role: 'user', content: userMessage },
        ],
        options: {
          temperature: 0.1,
          num_predict: 180,
          reasoning_effort: 'low',
        },
        stream: false,
        signal: controller.signal,
      })

      if (!response?.ok) {
        return { text: original, polished: false }
      }

      const data = await response.json()
      const candidate = stripOuterQuotes(
        data?.choices?.[0]?.message?.content ?? data?.message?.content ?? '',
      )
        .replace(/\s+/g, ' ')
        .trim()

      const maxAllowedLen = Math.max(original.length * 2.2, original.length + 120)
      if (!candidate || candidate.length > maxAllowedLen) {
        return { text: original, polished: false }
      }

      return {
        text: candidate,
        polished: candidate !== original,
      }
    } catch {
      return { text: original, polished: false }
    } finally {
      clearTimeout(timer)
    }
  }

  return { polish }
}
