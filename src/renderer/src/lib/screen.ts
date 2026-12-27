// Phones and tablets, for the web access. The app's own window is never this narrow.

import { useSyncExternalStore } from 'react'

const narrow = window.matchMedia('(max-width: 767px)')
const touch = window.matchMedia('(pointer: coarse)')

/** A screen too narrow for the sidebar beside the chat. */
export function useNarrowScreen(): boolean {
  return useSyncExternalStore(
    (changed) => {
      narrow.addEventListener('change', changed)
      return () => narrow.removeEventListener('change', changed)
    },
    () => narrow.matches
  )
}

/** A finger is the main pointer: no hover, and an on-screen keyboard. */
export const isTouch = (): boolean => touch.matches
