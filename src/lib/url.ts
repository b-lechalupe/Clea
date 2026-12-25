// The host of a URL, for display: the port kept, the text itself when it
// does not parse (a half-typed address in a settings field shows as typed).
// Not the sync helper — that one drops the port to spot loopback addresses
// (sync/shared.ts `bareHost`).

export function hostOf(u: string): string {
  try {
    return new URL(u).host
  } catch {
    return u
  }
}
