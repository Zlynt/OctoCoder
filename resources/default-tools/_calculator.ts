// Safe arithmetic evaluator (no eval). Supports + - * / % ^ (or **), unary minus,
// factorial (!), parentheses, constants and common math functions.

type Token = { type: 'num'; value: number } | { type: 'ident'; value: string } | { type: 'op'; value: string }

const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 }

const FUNCTIONS: Record<string, (...args: number[]) => number> = {
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  abs: Math.abs,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  atan2: Math.atan2,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  exp: Math.exp,
  ln: Math.log,
  log: (x, base) => (base === undefined ? Math.log10(x) : Math.log(x) / Math.log(base)),
  log2: Math.log2,
  log10: Math.log10,
  floor: Math.floor,
  ceil: Math.ceil,
  round: (x, digits = 0) => Math.round(x * 10 ** digits) / 10 ** digits,
  trunc: Math.trunc,
  sign: Math.sign,
  min: Math.min,
  max: Math.max,
  pow: Math.pow,
  hypot: Math.hypot
}

function tokenize(src: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    const rest = src.slice(i)
    const num = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(rest)
    if (num) {
      tokens.push({ type: 'num', value: parseFloat(num[0]) })
      i += num[0].length
      continue
    }
    const ident = /^[a-z_][a-z0-9_]*/i.exec(rest)
    if (ident) {
      tokens.push({ type: 'ident', value: ident[0].toLowerCase() })
      i += ident[0].length
      continue
    }
    if (rest.startsWith('**')) {
      tokens.push({ type: 'op', value: '^' })
      i += 2
      continue
    }
    const op = ch === '×' ? '*' : ch === '÷' ? '/' : ch
    if ('+-*/%^(),!'.includes(op)) {
      tokens.push({ type: 'op', value: op })
      i++
      continue
    }
    throw new Error(`Unexpected character '${ch}' at position ${i}`)
  }
  return tokens
}

function factorial(n: number): number {
  if (n < 0 || !Number.isInteger(n)) throw new Error('Factorial is only defined for non-negative integers')
  if (n > 170) return Infinity
  let r = 1
  for (let k = 2; k <= n; k++) r *= k
  return r
}

export function evaluate(src: string): number {
  const tokens = tokenize(String(src))
  let pos = 0
  const isOp = (v: string) => tokens[pos]?.type === 'op' && tokens[pos].value === v
  const expect = (v: string) => {
    if (!isOp(v)) throw new Error(`Expected '${v}'`)
    pos++
  }

  // expr := term (('+'|'-') term)*
  function expr(): number {
    let left = term()
    while (isOp('+') || isOp('-')) {
      const op = tokens[pos++].value
      const right = term()
      left = op === '+' ? left + right : left - right
    }
    return left
  }

  // term := unary (('*'|'/'|'%') unary)*
  function term(): number {
    let left = unary()
    while (isOp('*') || isOp('/') || isOp('%')) {
      const op = tokens[pos++].value
      const right = unary()
      left = op === '*' ? left * right : op === '/' ? left / right : left % right
    }
    return left
  }

  // unary := ('-'|'+') unary | power     (so -2^2 = -4)
  function unary(): number {
    if (isOp('-')) {
      pos++
      return -unary()
    }
    if (isOp('+')) {
      pos++
      return unary()
    }
    return power()
  }

  // power := postfix ('^' unary)?        (right-associative)
  function power(): number {
    const base = postfix()
    if (isOp('^')) {
      pos++
      return base ** unary()
    }
    return base
  }

  function postfix(): number {
    let v = primary()
    while (isOp('!')) {
      pos++
      v = factorial(v)
    }
    return v
  }

  function primary(): number {
    const t = tokens[pos]
    if (!t) throw new Error('Unexpected end of expression')
    if (t.type === 'num') {
      pos++
      return t.value
    }
    if (t.type === 'ident') {
      pos++
      if (isOp('(')) {
        const fn = FUNCTIONS[t.value]
        if (!fn) throw new Error(`Unknown function '${t.value}'`)
        pos++
        const args: number[] = []
        if (!isOp(')')) {
          args.push(expr())
          while (isOp(',')) {
            pos++
            args.push(expr())
          }
        }
        expect(')')
        return fn(...args)
      }
      if (t.value in CONSTANTS) return CONSTANTS[t.value]
      throw new Error(`Unknown identifier '${t.value}'`)
    }
    if (isOp('(')) {
      pos++
      const v = expr()
      expect(')')
      return v
    }
    throw new Error(`Unexpected '${t.value}'`)
  }

  const result = expr()
  if (pos < tokens.length) throw new Error(`Unexpected '${tokens[pos].value}'`)
  return result
}
