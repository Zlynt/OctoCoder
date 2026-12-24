// Types for OctoCoder tools. Import with:  import type { ToolDefinition } from './octocoder'

export type UserQuestion =
  | { kind: 'text'; question: string; placeholder?: string; multiline?: boolean }
  | { kind: 'multiple'; question: string; options: string[] }
  | { kind: 'select'; question: string; options: string[] }

export interface QuestionAnswer {
  /** Answer to a "text" question. */
  text?: string
  /** Options ticked/picked in a "multiple" or "select" question. */
  selected?: string[]
  /** What the user typed into the "Other" field of a choice question. */
  other?: string
}

export interface ToolContext {
  /** The chat this call belongs to (for a delegated agent, the chat that started the work). Use it to keep per-chat state. */
  chatId: string
  chatTitle: string
  /** The workspace folder from Settings. */
  workspaceDir: string
  /** Aborted when the user presses Stop. Pass it to fetch(), child processes, etc. */
  signal: AbortSignal
  /** Resolves a path against the workspace folder (also expands ~). */
  resolvePath(path: unknown): string
  /** Asks the user a question in the chat and waits for the answer (null if skipped or stopped). */
  ask(question: UserQuestion): Promise<QuestionAnswer | null>
  /** Read-before-edit and undo bookkeeping, for tools that change files. */
  files: {
    /** Records that the model has seen the file as it is now. Call it after reading or writing a file. */
    markRead(file: string): Promise<void>
    /** null if the file may be changed; otherwise why not (never read, or changed since). New files are always fine. */
    checkEditable(file: string): Promise<string | null>
    /** Saves the file's current content so the user can undo the change. Call it before changing a file. */
    backup(file: string): Promise<void>
  }
  /** The tools folder and the loaded tools (used by create_tool). */
  toolbox: {
    dir: string
    list(): Array<{ name: string; file?: string }>
    /** Reloads the tools folder now; resolves with the load errors. */
    reload(): Promise<Array<{ file: string; message: string }>>
  }
}

/** A picture a tool returns. The image type (PNG, JPEG, GIF, WebP) is detected from the bytes. */
export interface ToolImage {
  /** The image file's bytes as base64, without a "data:" prefix. */
  data: string
}

/** Return this from `run` to show the model pictures along with text (it must support images). */
export interface ToolResultWithImages {
  /** Text for the model, e.g. what the pictures are. */
  text?: string
  images: ToolImage[]
}

export interface ToolDefinition<Args = Record<string, any>> {
  /** Function name shown to the model: letters, digits, _ and -, at most 64 characters. */
  name: string
  /** What the tool does and when to use it. The model reads this. */
  description: string
  /** JSON Schema for the arguments object. */
  parameters: Record<string, unknown>
  /** Initial permissions; users can change them in Settings → Tools. */
  defaults?: { enabled?: boolean; autoApprove?: boolean }
  /** Changes nothing, so the model may call several such tools at once (default false). */
  readOnly?: boolean
  /** The tool calls ctx.files.backup() before changing a file, so its changes can be undone (default false). */
  backsUp?: boolean
  /**
   * Describes what the call will change as a unified diff. It is shown in the chat before the user
   * approves the call. Throw to reject the call right away, without asking the user.
   */
  preview?(args: Args, ctx: ToolContext): string | undefined | Promise<string | undefined>
  /**
   * Runs the tool. Return a string, or any JSON-serializable value, or { text, images } to send pictures
   * (see ToolResultWithImages). Throw to report an error.
   */
  run(args: Args, ctx: ToolContext): unknown | Promise<unknown>
}
