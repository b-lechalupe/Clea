// The day/night theme (settings): one reactive ref shared by the
// topbar button, the wiki header and the settings panel. It goes on
// <html data-theme> and is remembered in localStorage — a device
// preference, so it is not part of the settings store. The OS
// fallback is read through useMediaQuerySync (the house rule: no
// matchMedia outside useMediaQuery.ts).
//
// The topbar and the wiki button switch it at once (applyTheme); the
// settings panel previews it while it is open and puts back the theme it
// opened with on Cancel/Discard — it is the only thing that restores it.
// Without a stored choice the system preference decides (typography.css
// also follows it via prefers-color-scheme when no attribute is set).
import { ref } from 'vue'

export type Theme = 'day' | 'night'

const KEY = 'clea-theme'

/** The current theme: what the icons and the panel's segments read. */
export const theme = ref<Theme>('day')

/** Apply and remember. Private mode: the theme simply won't persist. */
export function applyTheme(next: Theme): void {
  theme.value = next
  document.documentElement.dataset.theme = next
  try {
    localStorage.setItem(KEY, next)
  } catch {
    /* private mode */
  }
}

/** Read the stored theme once, at boot (ChatLayout's setup). No stored
 *  choice: follow the system preference, given as a reactive ref from
 *  useMediaQuerySync. */
export function initTheme(prefersDark: { value: boolean }): void {
  const stored = localStorage.getItem(KEY)
  // Stored before the rename: light / dark are day / night.
  const legacy: Record<string, Theme> = { light: 'day', dark: 'night' }
  const known = stored === 'day' || stored === 'night' ? stored : legacy[stored ?? '']
  applyTheme(known ?? (prefersDark.value ? 'night' : 'day'))
}

export function toggleTheme(): void {
  applyTheme(theme.value === 'night' ? 'day' : 'night')
}
