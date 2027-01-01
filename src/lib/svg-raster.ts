// SVG attachments are rasterized to PNG at intake (ChatView.addFile), so
// the model only ever sees image_url parts — the same path as a .png.
//
// parseSvgDimensions is pure string/regex work (no DOMParser) so it is
// unit-testable in Node; rasterizeSvg needs the browser (Image + canvas)
// and is covered by the e2e images spec. The SVG is loaded ONLY as a
// data: URL through an Image element — never inline — so embedded scripts
// and external resources stay inert.

/** A numeric length attribute value: a plain number or number+px, single
 *  or double quotes are the caller's business (the attr regex strips
 *  them). Returns the number when positive and finite, else null. */
function numericLength(value: string | null): number | null {
  if (value === null) return null
  const m = /^\s*(-?(?:\d+(?:\.\d*)?|\.\d+))(?:px)?\s*$/.exec(value)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) && n > 0 ? n : null
}

/**
 * The intrinsic dimensions of the FIRST `<svg ...>` opening tag, or null
 * when the source gives none. width/height win when both are numeric
 * lengths (plain number or number+px); otherwise viewBox (exactly four
 * numbers, whitespace/comma separated) is the fallback. Percentages,
 * zero/negative, non-numeric and malformed values never count. null
 * means the source declares no usable dimensions — rasterizeSvg then
 * falls back to the browser's intrinsic size for the loaded image.
 */
export function parseSvgDimensions(svg: string): { width: number; height: number } | null {
  const tag = /<svg\b[^>]*>/.exec(svg)?.[0]
  if (!tag) return null
  // Attribute names are matched case-sensitively (SVG is XML) and must
  // start at a word boundary after whitespace — `data-width=` is not
  // `width=`.
  const attr = (name: string): string | null => {
    const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag)
    return m ? (m[1] ?? m[2] ?? null) : null
  }
  const width = numericLength(attr('width'))
  const height = numericLength(attr('height'))
  if (width !== null && height !== null) return { width, height }
  const viewBox = attr('viewBox')
  if (viewBox !== null) {
    const parts = viewBox.trim().split(/[\s,]+/).filter((p) => p !== '')
    if (parts.length === 4) {
      const vw = Number(parts[2])
      const vh = Number(parts[3])
      if (Number.isFinite(vw) && Number.isFinite(vh) && vw > 0 && vh > 0) return { width: vw, height: vh }
    }
  }
  return null
}

/**
 * Rasterize an SVG source to a PNG data URL. The long edge is clamped to
 * [1024, 2048] px (small SVGs upscale, huge ones downscale, aspect ratio
 * preserved). The canvas is filled WHITE before drawing: a transparent
 * PNG is composited onto black by vision encoders that drop the alpha
 * channel, which makes diagrams look inverted. Opaque white is the
 * neutral default every downstream RGB conversion preserves.
 * Dimensions resolve in order: explicit width/height or viewBox
 * (parseSvgDimensions), else the browser's intrinsic size from the
 * loaded Image (dimensionless SVGs render at the default object size,
 * 300x150), else 1024x1024.
 * Throws only on real failures: image load error (e.g. content that is
 * not an SVG), an unavailable canvas 2d context, or a draw/canvas error.
 */
export async function rasterizeSvg(svg: string): Promise<string> {
  // Without xmlns the Image element will not treat the source as SVG.
  const source = /(?:^|\s)xmlns\s*=/.test(svg)
    ? svg
    : svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"')
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(source)
  const img = new Image()
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve()
    img.onerror = () => reject(new Error('SVG image failed to load'))
    img.src = url
  })
  // Load first, size after: the fallbacks may come from the loaded image.
  const dims = parseSvgDimensions(svg)
  const { width, height } =
    dims ??
    (img.naturalWidth > 0 && img.naturalHeight > 0
      ? { width: img.naturalWidth, height: img.naturalHeight }
      : { width: 1024, height: 1024 })
  const long = Math.max(width, height)
  const scale = long < 1024 ? 1024 / long : long > 2048 ? 2048 / long : 1
  const canvasWidth = Math.max(1, Math.round(width * scale))
  const canvasHeight = Math.max(1, Math.round(height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = canvasWidth
  canvas.height = canvasHeight
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('canvas 2d context unavailable')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvasWidth, canvasHeight)
  ctx.drawImage(img, 0, 0, canvasWidth, canvasHeight)
  return canvas.toDataURL('image/png')
}
