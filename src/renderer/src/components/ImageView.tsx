import { useState } from 'react'
import { ImageOff } from 'lucide-react'
import type { ImageRef } from '@shared/types'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { useStoredImage } from '@/lib/images'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'

/** A picture that opens full size when clicked. */
export function Thumb({ src, name, className }: { src: string; name?: string; className?: string }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className={cn('overflow-hidden rounded-lg border bg-muted/40 outline-none focus-visible:ring-2 focus-visible:ring-ring/50', className)}
        title={name ? t('{name} (click to enlarge)', { name }) : t('Click to enlarge')}
        onClick={() => setOpen(true)}
      >
        <img src={src} alt={name ?? t('image')} className="size-full object-cover" draggable={false} />
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="flex max-h-[92vh] w-auto max-w-[min(94vw,1400px)] flex-col items-center gap-2 border-0 bg-transparent p-0 shadow-none sm:max-w-[min(94vw,1400px)]">
          <DialogTitle className="sr-only">{name ?? t('Image')}</DialogTitle>
          <DialogDescription className="sr-only">{t('Full size view')}</DialogDescription>
          <img src={src} alt={name ?? t('image')} className="max-h-[86vh] max-w-full rounded-lg object-contain" />
          {name && <span className="rounded bg-background/80 px-2 py-0.5 text-xs text-muted-foreground">{name}</span>}
        </DialogContent>
      </Dialog>
    </>
  )
}

function StoredThumb({ image }: { image: ImageRef }) {
  const { t } = useI18n()
  const url = useStoredImage(image.id)
  if (url === undefined) return <div className="size-24 animate-pulse rounded-lg border bg-muted/40" />
  if (url === null)
    return (
      <div className="flex size-24 flex-col items-center justify-center gap-1 rounded-lg border bg-muted/40 text-[10px] text-muted-foreground">
        <ImageOff className="size-4" />
        {t('unavailable')}
      </div>
    )
  return <Thumb src={url} name={image.name} className="size-24" />
}

/** The pictures of a message or tool result. */
export function ImageGallery({ images, className }: { images: ImageRef[]; className?: string }) {
  return (
    <div className={cn('flex flex-wrap gap-2', className)}>
      {images.map((image) => (
        <StoredThumb key={image.id} image={image} />
      ))}
    </div>
  )
}
