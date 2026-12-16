import type { ToolDefinition } from './octocoder'

const MAX_OPTIONS = 20

export default {
  name: 'ask_user',
  description:
    'Ask the user a question and wait for the answer. Use it when you need information, a decision or a preference ' +
    'that you cannot find out yourself, instead of guessing. Ask one question at a time. Types: ' +
    '"text" = free-text answer; "select" = the user picks exactly one of the options; ' +
    '"multiple" = the user picks any number of the options. For "select" and "multiple" the user can always ' +
    'type their own answer instead (an "Other" field is added automatically, so do not add one yourself).',
  parameters: {
    type: 'object',
    properties: {
      type: {
        type: 'string',
        enum: ['text', 'select', 'multiple'],
        description: '"text", "select" (choose one) or "multiple" (choose several)'
      },
      question: { type: 'string', description: 'The question to show the user' },
      options: {
        type: 'array',
        items: { type: 'string' },
        description: 'The choices, for "select" and "multiple" (at least 2)'
      },
      placeholder: { type: 'string', description: 'Optional hint shown in the empty text field, for "text"' },
      multiline: { type: 'boolean', description: 'For "text": show a large field for long answers (default false)' }
    },
    required: ['type', 'question']
  },
  defaults: { enabled: true, autoApprove: true },
  async run({ type, question, options, placeholder, multiline }, { ask }) {
    const q = String(question ?? '').trim()
    if (!q) throw new Error('"question" is required')

    if (type === 'text') {
      const a = await ask({
        kind: 'text',
        question: q,
        placeholder: typeof placeholder === 'string' ? placeholder : undefined,
        multiline: multiline === true
      })
      if (!a) return 'The user skipped the question without answering.'
      return `The user answered: ${a.text ?? ''}`
    }

    if (type !== 'select' && type !== 'multiple') throw new Error('"type" must be "text", "select" or "multiple"')
    const choices = [...new Set((Array.isArray(options) ? options : []).map((o) => String(o).trim()).filter(Boolean))]
    if (choices.length < 2) throw new Error('"options" needs at least 2 choices for "select" and "multiple"')

    const a = await ask({ kind: type, question: q, options: choices.slice(0, MAX_OPTIONS) })
    if (!a) return 'The user skipped the question without answering.'
    const selected = a.selected ?? []
    const other = a.other?.trim()
    if (!selected.length && !other) return 'The user skipped the question without answering.'
    const parts: string[] = []
    if (selected.length) parts.push(`${type === 'select' ? 'Selected' : 'Selected options'}: ${selected.map((s) => JSON.stringify(s)).join(', ')}`)
    if (other) parts.push(`Own answer (not one of the options): ${JSON.stringify(other)}`)
    return `The user answered. ${parts.join('. ')}`
  }
} satisfies ToolDefinition
