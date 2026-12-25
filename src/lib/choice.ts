// The option row of a ChoiceField. Kept DOM-free so its shape stays typed
// without a browser. The old popover's filtering and keyboard math are gone
// with the popover: the list is Menu's (and, for a model, ModelList's).

export interface ChoiceOption {
  value: string
  label: string
  /** Small line under the label (e.g. the absent-from-server note). */
  sub?: string
  /** The loaded model: shown bold, sr-only "(loaded)". */
  loaded?: boolean
}
