import { extractFileBlock } from '../magpie-doubao/lib/sandbox-files.mjs'

const MAX_CONTENT_CHARS = 2_000_000

function blocksOf(event, data) {
  if (event === 'STREAM_CHUNK') {
    return (data.patch_op || []).filter((patch) => patch.patch_object === 1)
      .flatMap((patch) => patch.patch_value?.content_block || [])
  }
  if (event === 'FULL_MSG_NOTIFY') return data.message?.content_block || []
  if (event === 'STREAM_MSG_NOTIFY') return data.content?.content_block || []
  return []
}

export function createTaskRunner(loader) {
  if (typeof loader?.chat !== 'function') {
    throw new TypeError('plugin loader must expose its provider-bound chat() entry')
  }

  return async function runTask(body, signal, onUpdate = async () => {}) {
    const progress = []
    const artifacts = new Map()
    let content = ''
    const responsePromise = loader.chat('https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, stream: true, doubao_office_task: true }),
      signal,
      onTaskEvent: async (event, data) => {
        for (const block of blocksOf(event, data)) {
          const status = block.block_type === 10019
            ? block.content?.file_operation_block?.header?.summary
            : block.block_type === 10010 ? block.content?.gen_image_block?.summary : undefined
          if (typeof status === 'string' && status.trim() && progress.at(-1) !== status.trim()) progress.push(status.trim())
          const artifact = block.block_type === 10020 ? extractFileBlock(block) : undefined
          if (artifact) artifacts.set(artifact.key, artifact)
        }
        await onUpdate({ progress, artifacts: [...artifacts.values()] })
      },
    })
    const response = signal ? await Promise.race([
      responsePromise,
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason || new DOMException('Aborted', 'AbortError')), { once: true })),
    ]) : await responsePromise

    if (!response.ok) {
      const payload = await response.json().catch(() => ({}))
      const detail = payload?.error || {}
      const error = new Error(detail.message || 'task request failed')
      Object.assign(error, detail, { status: response.status })
      throw error
    }
    if (!response.body) throw new Error('plugin returned no task stream')

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let streamError
    try {
      while (true) {
        signal?.throwIfAborted()
        const { done, value } = await reader.read()
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done })
        let boundary
        while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
          const frame = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '')
          const raw = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n')
          if (!raw || raw === '[DONE]') continue
          let item
          try { item = JSON.parse(raw) } catch { continue }
          if (item.error) {
            streamError = Object.assign(new Error(item.error.message || 'task failed'), item.error)
            break
          }
          const delta = item.choices?.[0]?.delta
          if (delta?.content) content = (content + delta.content).slice(-MAX_CONTENT_CHARS)
        }
        if (streamError || done) break
      }
    } finally {
      if (signal?.aborted) await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
    if (streamError) throw streamError
    signal?.throwIfAborted()
    return { content, progress, artifacts: [...artifacts.values()].map((artifact) => ({ ...artifact, url: artifact.url.replace(/([?&][^=&#]*(?:token|signature|credential|secret|authorization|cookie)[^=&#]*=)[^&#]*/gi, '$1[REDACTED]') })) }
  }
}
