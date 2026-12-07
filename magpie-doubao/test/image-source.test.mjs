/**
 * AC1 / AC3：附件来源只接受 data:、带 filename 的 base64、公网 http(s)。
 *
 * 远程用例走真实生产路径（默认守卫 + 钉住地址的 lookup），只是把假主机名的
 * 连接导到本机测试服务器：DNS 由注入的 resolve 判成公网，连接由 connect 导向 127.0.0.1。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadImage, loadFile } from '../lib/image-source.mjs'
import { fetchPublicBytes } from '../lib/net-guard.mjs'
import { prepareRequest } from '../lib/protocol.mjs'
import { startServer, guardedFetchOptions, publicUrl, resolveTo } from './helpers/net-fixtures.mjs'

/** 1x1 透明 PNG */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

test('本地路径和 file:// 对图片、文件都被拒：400 + local_path_not_supported，不返回字节', async () => {
  const targets = [
    '/etc/passwd',
    './relative.txt',
    '../up.txt',
    'C:\\Windows\\win.ini',
    '\\\\server\\share\\a.txt',
    'file:///etc/passwd',
    'file://localhost/etc/passwd',
  ]
  for (const target of targets) {
    await assert.rejects(() => loadImage(target), (error) => {
      assert.equal(error.status, 400)
      assert.equal(error.code, 'local_path_not_supported')
      assert.match(String(error.message), /data:|base64|http/)
      return true
    }, `图片 ${target} 必须被拒`)
    await assert.rejects(() => loadFile(target), (error) => {
      assert.equal(error.status, 400)
      assert.equal(error.code, 'local_path_not_supported')
      return true
    }, `文件 ${target} 必须被拒`)
    await assert.rejects(() => loadFile({ file_data: target, filename: 'a.txt' }), (error) => {
      assert.equal(error.status, 400)
      assert.equal(error.code, 'local_path_not_supported')
      return true
    }, `文件附件 ${target} 必须被拒`)
  }
})

test('从 prepareRequest 那层走一遍：image_url 裸路径、file.file_data 传 file:// 都被拒', async () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: '/root/.ssh/id_rsa' } },
        { type: 'file', file: { file_data: 'file:///root/.ssh/id_rsa', filename: 'k.txt' } },
      ],
    }],
  })
  assert.deepEqual(prepared.images, ['/root/.ssh/id_rsa'])
  assert.equal(prepared.files[0].data, 'file:///root/.ssh/id_rsa')

  await assert.rejects(() => loadImage(prepared.images[0]), (e) => e.status === 400 && e.code === 'local_path_not_supported')
  await assert.rejects(() => loadFile(prepared.files[0]), (e) => e.status === 400 && e.code === 'local_path_not_supported')
})

test('data: URL 与带 filename 的裸 base64 仍照旧可用', async () => {
  const fromData = await loadImage(`data:image/png;base64,${PNG.toString('base64')}`)
  assert.deepEqual(fromData.data, PNG)
  assert.equal(fromData.name, 'image.png')

  const fromFileData = await loadFile({ file_data: Buffer.from('hello').toString('base64'), filename: 'a.txt' })
  assert.equal(fromFileData.data.toString('utf8'), 'hello')
  assert.equal(fromFileData.name, 'a.txt')

  const pdf = await loadFile('data:application/pdf;base64,JVBERi0=')
  assert.equal(pdf.name, 'file.pdf')
})

test('远程：文件能下载；图片返回 PNG 能过，text/plain 或 HTML 被 400 unsupported_image；超 maxBytes 被拒', async () => {
  const html = '<html><body>login</body></html>'
  const server = await startServer((url) => {
    if (url.endsWith('/pic.png')) return [200, { 'content-type': 'image/png' }, PNG]
    if (url.endsWith('/page.png')) return [200, { 'content-type': 'image/png' }, html]
    if (url.endsWith('/text.png')) return [200, { 'content-type': 'text/plain' }, 'plain text']
    if (url.endsWith('/doc.pdf')) return [200, { 'content-type': 'application/pdf' }, '%PDF-1.4']
    return [404, {}, 'nope']
  }, { https: true })
  const connect = guardedFetchOptions(server, { resolve: resolveTo({}) })

  try {
    const image = await loadImage(publicUrl(server, '/pic.png'), undefined, connect)
    assert.deepEqual(image.data, PNG)
    assert.equal(image.name, 'pic.png')

    for (const path of ['/page.png', '/text.png']) {
      await assert.rejects(
        () => loadImage(publicUrl(server, path), undefined, connect),
        (e) => e.status === 400 && e.code === 'unsupported_image',
        `${path} 不是真图片，必须被嗅探拦下`,
      )
    }

    const file = await loadFile({ file_data: publicUrl(server, '/doc.pdf'), filename: 'spec.pdf' }, undefined, connect)
    assert.equal(file.data.toString('utf8'), '%PDF-1.4')
    assert.equal(file.name, 'spec.pdf')

    // 文件不嗅探：同一个 HTML 当文件下载是允许的
    const asFile = await loadFile(publicUrl(server, '/page.png'), undefined, connect)
    assert.equal(asFile.data.toString('utf8'), html)
    assert.equal(asFile.name, 'page.png')
    assert.equal(server.hits.length, 5)
  } finally {
    await server.close()
  }
})

test('远程：守卫拒绝的地址一律 400 blocked_address，且不发连接', async () => {
  const server = await startServer(() => [200, {}, 'secret'], { https: true })
  // 这里不注入 connectLookup：走的就是生产那条「守卫解析 + 判地址」的路，
  // 私网解析结果在连接之前就被拒，测试服务器一个请求都收不到。
  const connect = { resolve: resolveTo({ 'intranet.example.com': [{ address: '10.1.2.3', family: 4 }] }) }
  try {
    for (const url of [publicUrl(server, '/x', 'intranet.example.com'), 'https://127.0.0.1:1/x', 'https://[::1]:1/x']) {
      await assert.rejects(
        () => loadFile(url, undefined, connect),
        (e) => e.status === 400 && e.code === 'blocked_address',
        `${url} 应被拒`,
      )
    }
    for (const url of ['ftp://example.com/x', 'https://user:pass@example.com/x', 'file:///etc/passwd']) {
      await assert.rejects(
        () => loadFile(url, undefined, connect),
        (e) => e.status === 400 && e.code === 'local_path_not_supported',
        `${url} 应被拒`,
      )
    }
    assert.deepEqual(server.hits, [], '本机测试服务器不该收到任何连接')
  } finally {
    await server.close()
  }
})

test('远程超限：超过 maxBytes 立刻拒（content-length 和流式计数两条路）', async () => {
  const big = Buffer.alloc(300 * 1024, 7)
  const server = await startServer((url) => (url.endsWith('/len.bin')
    ? [200, { 'content-type': 'application/octet-stream', 'content-length': String(big.length) }, big]
    : [200, { 'content-type': 'application/octet-stream' }, big]))
  const options = { resolve: resolveTo({}), maxBytes: 1024 }
  const connectLookup = guardedFetchOptions(server).connectLookup
  const ca = guardedFetchOptions(server).ca
  try {
    for (const path of ['/len.bin', '/stream.bin']) {
      await assert.rejects(
        () => fetchPublicBytes(publicUrl(server, path, 'public.example.com', 'http'), { ...options, connectLookup }),
        (e) => e.code === 'too_large' && e.status === 400,
        `${path} 超限应被拒`,
      )
    }
    // 附件层自己的 20MB 上限还在，超限错误码沿用 image_too_large
    const oversized = 'data:image/png;base64,' + Buffer.alloc(20 * 1024 * 1024 + 16, 1).toString('base64')
    await assert.rejects(
      () => loadImage(oversized),
      (e) => e.status === 400 && e.code === 'image_too_large',
    )
  } finally {
    await server.close()
  }
})
