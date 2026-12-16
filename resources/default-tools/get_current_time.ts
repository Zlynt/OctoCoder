import type { ToolDefinition } from './octocoder'

export default {
  name: 'get_current_time',
  description: 'Get the current local date, time and timezone of the user.',
  parameters: { type: 'object', properties: {} },
  defaults: { enabled: true, autoApprove: true },
  run() {
    const now = new Date()
    return {
      iso: now.toISOString(),
      local: now.toLocaleString('en-US', { dateStyle: 'full', timeStyle: 'long' }),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      unix: Math.floor(now.getTime() / 1000)
    }
  }
} satisfies ToolDefinition
