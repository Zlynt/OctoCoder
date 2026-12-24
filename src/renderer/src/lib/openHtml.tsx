import { createContext, useContext } from 'react'

/** Opens a local HTML file in the browser of the chat on screen; provided by the app, absent outside a chat. */
export const OpenHtmlContext = createContext<((target: string) => void) | null>(null)
export const useOpenHtml = () => useContext(OpenHtmlContext)

/** A path or file: address of an HTML page (not a web address). */
export function isHtmlPath(target: string | undefined): target is string {
  if (!target || (/^[a-z][a-z0-9+.-]*:/i.test(target) && !/^file:/i.test(target))) return false
  if (/^\w:[\\/]/.test(target)) return /\.(html?|xhtml)$/i.test(target.replace(/[?#].*$/, ''))
  return /\.(html?|xhtml)$/i.test(target.replace(/[?#].*$/, ''))
}
