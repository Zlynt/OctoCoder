// Images in the renderer: loading stored ones, and turning picked/dropped/pasted files into uploads.

import { useEffect, useState } from 'react'
import { IMAGE_MIME_TYPES, MAX_IMAGE_BYTES, PDF_MIME, type ImageUpload } from '@shared/types'
import { N_, t } from '@/lib/i18n'

const cache = new Map<string, Promise<string | null>>()

/** The "data:" URL of an image stored with a chat. Cached, because messages re-render often. */
export function loadImage(id: string): Promise<string | null> {
  let p = cache.get(id)
  if (!p) {
    p = window.octo.getImage(id).catch(() => null)
    cache.set(id, p)
    void p.then((url) => {
      if (url === null) cache.delete(id) // maybe it was not saved yet: try again next time
    })
  }
  return p
}

/** undefined while loading, null if the image is gone. */
export function useStoredImage(id: string): string | null | undefined {
  const [url, setUrl] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    setUrl(undefined)
    void loadImage(id).then((u) => live && setUrl(u))
    return () => {
      live = false
    }
  }, [id])
  return url
}

const EXTENSIONS: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }

/** The image type of a file (by its type, else its extension), or undefined if it is not a supported image. */
export function imageTypeOf(file: File): string | undefined {
  if ((IMAGE_MIME_TYPES as readonly string[]).includes(file.type)) return file.type
  return EXTENSIONS[file.name.split('.').pop()?.toLowerCase() ?? '']
}

/** A PDF file (the agent reads it with read_pdf). */
export function isPdf(file: { name: string; type: string }): boolean {
  return file.type === PDF_MIME || file.name.toLowerCase().endsWith('.pdf')
}

/** Translate with t() when showing it. */
export const UNSUPPORTED_IMAGE = N_('Only images (PNG, JPEG, GIF, WebP) and PDF files can be attached.')

/** Reads a file as an upload. Throws a message fit for the user. */
export async function fileToUpload(file: File): Promise<ImageUpload> {
  const mimeType = isPdf(file) ? PDF_MIME : imageTypeOf(file)
  if (!mimeType) throw new Error(t(UNSUPPORTED_IMAGE))
  if (file.size > MAX_IMAGE_BYTES) throw new Error(t('{name} is too large (the limit is {mb} MB).', { name: file.name || t('The image'), mb: MAX_IMAGE_BYTES / 1048576 }))
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error(t('Could not read {name}.', { name: file.name || t('the image') })))
    reader.readAsDataURL(file)
  })
  return { name: file.name || undefined, mimeType, data: url.slice(url.indexOf(',') + 1) }
}

export const uploadUrl = (u: ImageUpload): string => `data:${u.mimeType};base64,${u.data}`
