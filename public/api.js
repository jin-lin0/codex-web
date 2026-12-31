// An already running server can serve newer files while its jobs finish.
export const hasWorkspace=globalThis.document?.querySelector?.('meta[name=desk-workspace]')?.content==='1'

const disconnected = '本地服务已断开，请检查服务是否运行。'

export async function api(action, body = {}, signal) {
  const token = document.querySelector('meta[name=desk-token]').content
  let response
  try {
    response = await fetch('/api/' + action, {
      method: 'POST', signal, body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-Desk-Token': token }
    })
  } catch { throw new Error(disconnected) }
  if (!response.ok) {
    const result = await response.json().catch(() => null)
    throw Object.assign(new Error(result?.error || '本地请求失败。'), {code: result?.code,http:response.status})
  }
  return ['ask','watch','teamRun'].includes(action) ? response.body : response.json()
}

// A JSON record or a UTF-8 character can span multiple network chunks.
export async function* readEvents(stream) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const lines = (buffer + value).split('\n')
      buffer = lines.pop()
      for (const line of lines) if (line.trim()) yield JSON.parse(line)
    }
    if (buffer.trim()) yield JSON.parse(buffer)
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
