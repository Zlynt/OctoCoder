// Small helpers for the folder-backed stores (agents, automations).

import fs from 'node:fs'

/** Watches a folder and calls onChange (debounced). Returns a function that stops watching. */
export function watchFolder(dir: string, onChange: () => void, delay = 200): () => void {
  let timer: NodeJS.Timeout | undefined
  let watcher: fs.FSWatcher | undefined
  try {
    watcher = fs.watch(dir, () => {
      clearTimeout(timer)
      timer = setTimeout(onChange, delay)
    })
    watcher.on('error', () => watcher?.close())
  } catch (err) {
    console.error(`Cannot watch ${dir}:`, (err as Error).message)
  }
  return () => {
    clearTimeout(timer)
    watcher?.close()
  }
}

export function writeFileAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}

/** Ids double as file names: letters, digits, "-" and "_". */
export const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/

export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'item'
  )
}
