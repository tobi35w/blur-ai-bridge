import { normalizeDialogue } from '../prompts/promptContext.js'
export const normalizeText = value => typeof value === 'string' ? value.trim() : ''
export function normalizeTranscript(messages = []) { return normalizeDialogue(messages) }
export function toGroqMessages(messages = []) { return normalizeDialogue(messages, { includeSystem: true }).map(({ role, content }) => ({ role, content })) }
