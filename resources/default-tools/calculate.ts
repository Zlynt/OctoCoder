import type { ToolDefinition } from './octocoder'
import { evaluate } from './_calculator'

export default {
  name: 'calculate',
  description:
    'Evaluate a math expression exactly. Supports + - * / % ^, parentheses, factorial (!), constants pi/e/tau and functions sqrt, cbrt, sin, cos, tan, asin, acos, atan, log (base 10, or log(x, base)), ln, log2, exp, abs, round(x, digits), floor, ceil, min, max, pow, hypot. Use it for any non-trivial arithmetic.',
  parameters: {
    type: 'object',
    properties: {
      expression: { type: 'string', description: 'The expression, e.g. "sqrt(2) * (3 + 4)^2"' }
    },
    required: ['expression']
  },
  defaults: { enabled: true, autoApprove: true },
  run({ expression }) {
    return { expression, result: evaluate(String(expression)) }
  }
} satisfies ToolDefinition
