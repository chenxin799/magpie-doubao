/**
 * 把 OpenAI 的 image_url / file 取成字节。
 *
 * 支持四种：
 *  - data:<mime>;base64,...  内联 base64（最常见）
 *  - 纯 base64（OpenAI file.file_data 可能不带 data: 前缀，配合 filename 使用）
 *  - https://...             远程资源，直接下载
 *  - file:///... 或裸路径     本地文件
 */
import { ProviderError } from './errors.mjs'
import { basename } from 'node:path'

const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_FILE_BYTES = 200 * 1024 * 1024

const EXT_BY_MIME = {
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'application/json': 'json',
  'application/zip': 'zip',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
}

function defaultNameForMime(mime, fallback = 'file.bin') {
  const clean = String(mime || '').split(';')[0].trim().toLowerCase()
  if (!clean) return fallback
  if (EXT_BY_MIME[clean]) return `file.${EXT_BY_MIME[clean]}`
  const sub = clean.split('/')[1]
  if (sub && /^[a-z0-9.+-]+$/.test(sub)) return `file.${sub.replace(/\+.*$/, '')}`
  return fallback
}

async function readBytesFromSource(source, signal, { maxBytes, tooLargeMessage, kindLabel, requireImageDataMime, defaultName, explicitName }) {
  const text = String(source || '')
  if (!text) {
    throw new ProviderError(`${kindLabel}地址为空。`, 400, requireImageDataMime ? 'invalid_image' : 'invalid_file')
  }

  // data URL
  const dataMatch = text.match(/^data:([^;,]+)?(;base64)?,(.*)$/s)
  if (dataMatch) {
    const mime = dataMatch[1] || (requireImageDataMime ? 'image/png' : 'application/octet-stream')
    if (requireImageDataMime && !/^image\//.test(mime)) {
      throw new ProviderError(`不支持的内容类型 ${mime}。`, 400, 'unsupported_image')
    }
    const data = dataMatch[2]
      ? Buffer.from(dataMatch[3], 'base64')
      : Buffer.from(decodeURIComponent(dataMatch[3]), 'utf8')
    if (data.length > maxBytes) throw new ProviderError(tooLargeMessage, 400, requireImageDataMime ? 'image_too_large' : 'file_too_large')
    const name = explicitName || (requireImageDataMime ? `image.${mime.split('/')[1] || 'png'}` : defaultNameForMime(mime, defaultName))
    return { data, name, mime }
  }

  // 远程
  if (/^https?:\/\//i.test(text)) {
    const response = await fetch(text, { signal: signal ?? AbortSignal.timeout(60_000) })
    if (!response.ok) {
      throw new ProviderError(`下载${kindLabel}失败（${response.status}）。`, 400, requireImageDataMime ? 'image_download_failed' : 'file_download_failed')
    }
    const length = Number(response.headers.get('content-length') || 0)
    if (length > maxBytes) throw new ProviderError(tooLargeMessage, 400, requireImageDataMime ? 'image_too_large' : 'file_too_large')
    const data = Buffer.from(await response.arrayBuffer())
    if (data.length > maxBytes) throw new ProviderError(tooLargeMessage, 400, requireImageDataMime ? 'image_too_large' : 'file_too_large')
    const mime = response.headers.get('content-type')?.split(';')[0]?.trim() || ''
    const urlName = basename(new URL(text).pathname)
    const name = explicitName || (urlName && urlName !== '/' ? urlName : '') || (requireImageDataMime ? defaultName : defaultNameForMime(mime, defaultName))
    return { data, name, mime }
  }

  // OpenAI Chat Completions `file.file_data` 可能是裸 base64 字符串（不带 data: 前缀）
  if (!requireImageDataMime && explicitName && !text.startsWith('file://') && !/[\\/:]/.test(text) && /^[A-Za-z0-9+/=\r\n]+$/.test(text) && text.length >= 4) {
    const data = Buffer.from(text, 'base64')
    if (data.length > maxBytes) throw new ProviderError(tooLargeMessage, 400, 'file_too_large')
    return { data, name: explicitName, mime: '' }
  }

  // 本地文件
  const { readFile } = await import('node:fs/promises')
  let path = text
  if (text.startsWith('file://')) {
    const parsed = new URL(text)
    path = process.platform === 'win32' && /^\/[A-Za-z]:/.test(parsed.pathname) ? parsed.pathname.slice(1) : decodeURIComponent(parsed.pathname)
  }
  try {
    const data = await readFile(path)
    if (data.length > maxBytes) throw new ProviderError(tooLargeMessage, 400, requireImageDataMime ? 'image_too_large' : 'file_too_large')
    return { data, name: explicitName || basename(path) || defaultName, mime: '' }
  } catch (error) {
    if (error instanceof ProviderError) throw error
    throw new ProviderError(`读取本地${kindLabel}失败：${error.message}`, 400, requireImageDataMime ? 'image_read_failed' : 'file_read_failed')
  }
}

export async function loadImage(url, signal) {
  const { data, name } = await readBytesFromSource(url, signal, {
    maxBytes: MAX_IMAGE_BYTES,
    tooLargeMessage: '图片超过 20MB。',
    kindLabel: '图片',
    requireImageDataMime: true,
    defaultName: 'image.png',
  })
  return { data, name }
}

/**
 * 读取任意文件（PDF / Word / TXT / ZIP 等），支持 data: URL、裸 base64、http(s): URL 和本地路径。
 */
export async function loadFile(input, signal) {
  if (input && typeof input === 'object' && Buffer.isBuffer(input.data)) {
    if (input.data.length > MAX_FILE_BYTES) throw new ProviderError('文件超过 200MB。', 400, 'file_too_large')
    if (input.data.length === 0) throw new ProviderError('文件内容为空。', 400, 'empty_file')
    return { data: input.data, name: input.name || input.filename || 'file.bin', mime: input.mime || '' }
  }
  const source = typeof input === 'string' ? input : (input?.file_data ?? input?.url ?? input?.data ?? '')
  const explicitName = typeof input === 'object' ? (input?.filename || input?.name || '') : ''
  const loaded = await readBytesFromSource(source, signal, {
    maxBytes: MAX_FILE_BYTES,
    tooLargeMessage: '文件超过 200MB。',
    kindLabel: '文件',
    requireImageDataMime: false,
    defaultName: 'file.bin',
    explicitName,
  })
  if (loaded.data.length === 0) throw new ProviderError('文件内容为空。', 400, 'empty_file')
  return loaded
}
