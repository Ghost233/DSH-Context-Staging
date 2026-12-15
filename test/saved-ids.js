// A successful single-output save first yields a receipt. Later requests keep
// its card on the original tool result even after the management pair retires.
export function savedIds(request) {
  const ids = new Set()
  for (const { role, content } of request.messages) {
    if (role !== 'tool' || typeof content !== 'string') continue
    const id = /^(?:Saved output (cs-[a-f0-9-]+)\.$|Context staging card (cs-[a-f0-9-]+)\n)/.exec(content)
    if (id) ids.add(id[1] ?? id[2])
  }
  return [...ids]
}
