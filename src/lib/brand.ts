// Brand images: the one place the day / night file is picked.
// Callers pass the asset kind and whether the theme is day; the
// `/brand/` paths live here and nowhere else.
export type BrandAsset = 'hat' | 'quill-paraphe' | 'quill-indicator'

export function brandUrl(asset: BrandAsset, day: boolean): string {
  return `/brand/${asset}-${day ? 'jour' : 'nuit'}.svg`
}
