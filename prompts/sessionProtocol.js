export const END_TOKEN = '<END_SIMULATION/>'
const CONTROL = /<\s*\/?\s*(?:end_simulation|blur_end|end_session|simulate_end)\s*\/?\s*>/gi
export function stripControlTokens(value) { return String(value ?? '').replace(CONTROL, '').trim() }
export function containsEndToken(value) { return /<\s*\/?\s*(?:end_simulation|blur_end|end_session|simulate_end)\s*\/?\s*>/i.test(String(value ?? '')) }

const CLEAR_CLOSURE_RE = /\b(goodbye|bye|see you|talk later|talk soon|take care|have a good|gotta go|have to go|catch you later|thanks,?\s*(that'?s all|i'?m good)|we'?re done|we are done|good night|goodnight|signing off|leave me alone|don'?t contact me)\b/i
const OPEN_FLOOR_INVITE_RE = /\b(what'?s on your mind|go ahead|tell me|i'?m listening|lay it on me|shoot|what did you want to|what do you mean|let'?s hear it|what happened|keep going|continue|talk to me)\b[.!?\s]*$/i
const OPEN_TOPIC_RE = /\b(want to tell|wanna tell|need to tell|need to talk|want to talk|got something to|have something to|can i ask|let me explain|wait|hold on)\b/i

export function shouldAcceptModelEndTag({ assistantContent = '', messages = [] } = {}) {
  const cleaned = stripControlTokens(assistantContent).trim()
  if (!cleaned) return false
  if (cleaned.endsWith('?') || OPEN_FLOOR_INVITE_RE.test(cleaned)) return false
  const userMessages = (Array.isArray(messages) ? messages : []).filter((m) => m?.role === 'user')
  const lastUser = String(userMessages[userMessages.length - 1]?.content ?? '').trim()
  if (lastUser.endsWith('?')) return false
  if (OPEN_TOPIC_RE.test(lastUser) && !CLEAR_CLOSURE_RE.test(lastUser)) return false
  if (userMessages.length < 3) {
    return CLEAR_CLOSURE_RE.test(lastUser) || CLEAR_CLOSURE_RE.test(cleaned)
  }
  return true
}
export function createEndTokenFilter() {
  let pending = '', ended = false
  return {
    push(delta = '', final = false) {
      if (ended) return { text: '', ended: true }
      pending += String(delta)
      const match = /<\s*\/?\s*(?:end_simulation|blur_end|end_session|simulate_end)\s*\/?\s*>/i.exec(pending)
      if (match) { const text = pending.slice(0, match.index); pending = ''; ended = true; return { text, ended } }
      const open = pending.lastIndexOf('<')
      if (!final && open >= 0 && pending.length - open < 80) {
        const text = pending.slice(0, open); pending = pending.slice(open); return { text, ended: false }
      }
      const text = pending; pending = ''; return { text, ended: false }
    },
  }
}
export function createSseDecoder(onEvent) {
  let buffer = ''
  const consume = frame => {
    const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (!data) return
    if (data.trim() === '[DONE]') { onEvent({ done: true }); return }
    try { onEvent(JSON.parse(data)) } catch (error) { if (!(error instanceof SyntaxError)) throw error }
  }
  return {
    push(chunk = '', final = false) {
      buffer = (buffer + chunk).replace(/\r\n/g, '\n')
      if (buffer.length > 1024 * 1024) throw new Error('Oversized stream frame')
      let at
      while ((at = buffer.indexOf('\n\n')) >= 0) { const frame = buffer.slice(0, at); buffer = buffer.slice(at + 2); consume(frame) }
      if (final && buffer.trim()) { consume(buffer); buffer = '' }
    },
  }
}

