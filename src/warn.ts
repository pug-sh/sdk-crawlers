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
  return (await connectError(res)).message
}

/** A non-2xx answer's Connect error code, if its body has one, and its message or else its status text. */
export async function connectError(res: Response): Promise<{ code: string | undefined; message: string }> {
  try {
    const { code, message } = JSON.parse(await res.text()) as { code?: unknown; message?: unknown }
    return {
      code: typeof code === 'string' ? code : undefined,
      message: typeof message === 'string' ? message : res.statusText,
    }
  } catch {
    return { code: undefined, message: res.statusText }
  }
}
