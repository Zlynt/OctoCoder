# OctoCoder tools

Every `.ts` file in this folder is a tool the model can call. The app watches the folder and
reloads tools as soon as a file is added, changed or removed.

- A tool file default-exports one tool, or an array of tools (see `octocoder.d.ts`).
- Files starting with `_` (and `.d.ts` files) are helpers, not tools. Tools can import them,
  or npm packages installed in this folder. Each tool is bundled with esbuild before loading.
- Tools run inside OctoCoder with full access to your computer, like any script you run.
  Only add tools you trust.

```ts
import type { ToolDefinition } from './octocoder'

export default {
  name: 'roll_dice',
  description: 'Roll an N-sided die.',
  parameters: {
    type: 'object',
    properties: { sides: { type: 'integer', description: 'Number of sides' } },
    required: ['sides']
  },
  defaults: { enabled: true, autoApprove: true },
  run({ sides }) {
    return 1 + Math.floor(Math.random() * Number(sides))
  }
} satisfies ToolDefinition
```

A tool can also return pictures, for example a screenshot or a chart it drew. Return
`{ text, images: [{ data: <base64 of a PNG, JPEG, GIF or WebP file> }] }` from `run`: the pictures
are shown in the chat and sent to the model (which must support images). See `read_file.ts`.

Optional fields on a tool:

- `readOnly: true`: it changes nothing, so the model may call several such tools at once.
- `preview(args, ctx)`: returns a unified diff shown in the chat before the user approves the call.
  Throw to reject the call early.
- `backsUp: true` with `ctx.files.backup(file)` before each change: the change can be undone from
  the chat (checkpoints). Tools that change things without it (like `run_command`) are still
  covered when the workspace is a git repository. Read-before-edit works through
  `ctx.files.checkEditable(file)` and `ctx.files.markRead(file)`; see `write_file.ts`.

Agents can write tools too, with `create_tool`. It asks for approval and shows the code first. A file it
writes starts with `// octocoder:agent-created`; such a tool always asks before each call, whatever its
`defaults` say (only you can change that, in Settings → Tools).

Permissions (enabled, ask before running) are set in Settings → Tools. A tool's `defaults` only
set the initial values.
