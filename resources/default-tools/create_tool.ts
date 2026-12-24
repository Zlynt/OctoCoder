import fs from 'node:fs/promises'
import path from 'node:path'
import type { ToolDefinition } from './octocoder'
import { limitDiff, unifiedDiff } from './_diff'

// Keep in step with AGENT_TOOL_MARKER in toolLoader.ts: tools carrying it cannot approve themselves.
const MARKER = '// octocoder:agent-created'
const NAME = /^[a-z][a-z0-9_]{1,63}$/

interface Args {
  name?: unknown
  description?: unknown
  parameters?: unknown
  code?: unknown
  read_only?: unknown
  replace?: unknown
}

/** The tool file for the arguments, or throws why they are not acceptable. */
function build(a: Args, ctx: { toolbox: { dir: string; list(): Array<{ name: string; file?: string }> } }): { file: string; source: string; replace: boolean } {
  const name = String(a.name ?? '')
  if (!NAME.test(name)) throw new Error('"name" must be lowercase letters, digits and "_", starting with a letter (2-64 characters), e.g. "word_count"')
  if (name.startsWith('mcp__') || name.startsWith('agent__')) throw new Error('That name prefix is reserved')
  const description = String(a.description ?? '').trim()
  if (!description) throw new Error('"description" is required: say what the tool does and when to use it')
  const code = String(a.code ?? '')
  if (!code.trim()) throw new Error('"code" is required: the body of the tool\'s run(args, ctx) function')
  if (a.parameters !== undefined && (typeof a.parameters !== 'object' || a.parameters === null || Array.isArray(a.parameters)))
    throw new Error('"parameters" must be a JSON Schema object like { "type": "object", "properties": { ... } }')
  const parameters = (a.parameters as Record<string, unknown> | undefined) ?? { type: 'object', properties: {} }
  const file = path.join(ctx.toolbox.dir, `${name}.ts`)
  const clash = ctx.toolbox.list().find((t) => t.name === name && t.file !== `${name}.ts`)
  if (clash) throw new Error(`A tool named "${name}" already exists (${clash.file ?? 'built in'}). Pick another name.`)
  const body = code.replace(/\r\n/g, '\n').replace(/\s+$/, '').split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')
  const source = `${MARKER}
import type { ToolDefinition } from './octocoder'

export default {
  name: ${JSON.stringify(name)},
  description: ${JSON.stringify(description)},
  parameters: ${JSON.stringify(parameters, null, 2).replace(/\n/g, '\n  ')},
  defaults: { enabled: true, autoApprove: false },${a.read_only === true ? '\n  readOnly: true,' : ''}
  async run(args, ctx) {
${body}
  }
} satisfies ToolDefinition
`
  return { file, source, replace: a.replace === true }
}

async function readIfExists(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** An existing file may only be replaced when an agent made it too, never the user's own or a default tool. */
function checkOverwrite(old: string | null, name: string, replace: boolean): void {
  if (old === null) return
  if (!old.startsWith(MARKER)) throw new Error(`${name}.ts already exists and was not created by an agent, so it is not changed. Pick another name.`)
  if (!replace) throw new Error(`You already created a tool named "${name}". Set "replace": true to change it.`)
}

export default {
  name: 'create_tool',
  description:
    'Create a new tool for yourself (and other agents) when none of your tools can do what you need, for example a parser, a converter, or a call to an API. ' +
    'Give a name, a description (what it does, when to use it), the JSON Schema of its arguments, and "code": the BODY of an async function run(args, ctx) written in TypeScript/JavaScript; it must return a string or JSON-serializable value, or throw on failure. ' +
    'Inside the body use `args` for the arguments and `ctx` for ctx.workspaceDir, ctx.resolvePath(p) and ctx.signal; load modules with require("node:fs") or await import("node:path"); fetch() is available. ' +
    'The user sees the code and must approve it. The new tool is available as soon as it loads, runs with full access to the computer, and asks the user for approval every time it is called (only the user can change that, in Settings → Tools). ' +
    'If it fails to load, the error comes back so you can fix it and try again. Test it with a harmless call before relying on it.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Tool name: lowercase letters, digits, "_" (e.g. word_count)' },
      description: { type: 'string', description: 'What the tool does and when to use it (the model reads this)' },
      parameters: { type: 'object', description: 'JSON Schema of the arguments: { type: "object", properties: {...}, required: [...] }' },
      code: { type: 'string', description: 'Body of async run(args, ctx): statements that end with `return <result>`' },
      read_only: { type: 'boolean', description: 'true if the tool changes nothing (several calls may then run at once)' },
      replace: { type: 'boolean', description: 'true to replace a tool you created earlier with the same name' }
    },
    required: ['name', 'description', 'code']
  },
  defaults: { enabled: true, autoApprove: false },
  backsUp: true,
  async preview(args, ctx) {
    const { file, source, replace } = build(args, ctx)
    const name = path.basename(file, '.ts')
    const old = await readIfExists(file)
    checkOverwrite(old, name, replace)
    return limitDiff(unifiedDiff(old ?? '', source, old === null ? '/dev/null' : `a/${name}.ts`, `b/${name}.ts`), 600)
  },
  async run(args, ctx) {
    const { file, source, replace } = build(args, ctx)
    const name = path.basename(file, '.ts')
    const old = await readIfExists(file)
    checkOverwrite(old, name, replace)
    await ctx.files.backup(file)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, source, 'utf8')
    const errors = (await ctx.toolbox.reload()).filter((e) => e.file === `${name}.ts`)
    const loaded = ctx.toolbox.list().some((t) => t.name === name && t.file === `${name}.ts`)
    if (errors.length || !loaded) {
      // Do not leave a broken tool behind: put back what was there.
      if (old === null) await fs.rm(file, { force: true })
      else await fs.writeFile(file, old, 'utf8')
      await ctx.toolbox.reload()
      throw new Error(`The tool did not load and was ${old === null ? 'removed' : 'reverted'}:\n${errors.map((e) => e.message).join('\n') || 'unknown error'}\nFix the code and call create_tool again.`)
    }
    return `${old === null ? 'Created' : 'Replaced'} the tool "${name}" (${file}). It is available now; each call asks the user for approval.`
  }
} satisfies ToolDefinition
