const warned = new Set<string>()

export function warnOnce(kind: string, message: string, detail?: unknown): void {
  if (warned.has(kind)) return
  warned.add(kind)
  // A detail that can't be printed, or a console that throws, mustn't break the site.
  try {
    console.warn(`@pug-sh/crawlers: ${message}${detail === undefined ? '' : ` (${String(detail)})`}`)
  } catch {}
}

export async function reason(res: Response): Promise<string> {
  try {
    return (JSON.parse(await res.text()) as { message?: string }).message ?? res.statusText
  } catch {
    return res.statusText
  }
}
