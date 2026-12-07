import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractFileBlock, getFileUrls, downloadSandboxFile, listSyncFiles, GET_FILE_URL_PATH, FILE_SYNC_GET_FILES_PATH } from '../lib/sandbox-files.mjs'
import { readDoubao } from '../lib/stream.mjs'
import { chat, _setSandboxTestConnect } from '../lib/chat.mjs'
import { startServer, connectLookupFor, guardedFetchOptions, publicUrl, resolveTo } from './helpers/net-fixtures.mjs'

function sse(events) {
  const body = events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

function chunk(blocks, patchType = 2) {
  return { event: 'STREAM_CHUNK', data: { message_id: 'm', patch_op: [{ patch_object: 1, patch_type: patchType, patch_value: { content_block: blocks } }] } }
}

test('extractFileBlock 提取 10020 产物信息并过滤非 https 链接', () => {
  const block = {
    block_type: 10020,
    block_id: 'b1',
    content: {
      file_block: {
        type: 'md',
        name: '活动策划方案.md',
        uri: 'tos-cn-i-ik7evvg4ik/rc/pc/super_tool/abc.md',
        url: 'https://p26-flow-sign.byteimg.com/abc.md?x-signature=1',
        size: '8684',
        path: '/home/user/Doubao/chats/1/活动策划方案.md',
      },
    },
  }
  assert.deepEqual(extractFileBlock(block), {
    key: 'tos-cn-i-ik7evvg4ik/rc/pc/super_tool/abc.md',
    name: '活动策划方案.md',
    type: 'md',
    size: 8684,
    uri: 'tos-cn-i-ik7evvg4ik/rc/pc/super_tool/abc.md',
    url: 'https://p26-flow-sign.byteimg.com/abc.md?x-signature=1',
    path: '/home/user/Doubao/chats/1/活动策划方案.md',
  })

  assert.equal(
    extractFileBlock({ block_type: 10020, content: { file_block: { name: 'a.txt', url: 'http://insecure.example/a.txt' } } }),
    undefined,
    '仅有非 https url 且无 uri 时应丢弃',
  )
  assert.equal(extractFileBlock({ block_type: 10019, content: {} }), undefined)
})

test('readDoubao 收录 10020 file_block 去重并在产物文件小节交付，纯产物任务不报 empty_stream', async () => {
  const fileA1 = {
    block_type: 10020,
    block_id: 'f1',
    is_finish: false,
    content: { file_block: { type: 'md', name: 'plan.md', uri: 'tos-cn-i-x/plan.md', path: '/tmp/plan.md' } },
  }
  const fileA2 = {
    block_type: 10020,
    block_id: 'f1',
    is_finish: true,
    content: { file_block: { type: 'md', name: 'plan.md', uri: 'tos-cn-i-x/plan.md', url: 'https://cdn.example.com/plan.md?sig=1', size: '120', path: '/tmp/plan.md' } },
  }
  const deltas = []
  for await (const d of readDoubao(
    sse([chunk([fileA1]), chunk([fileA2]), { event: 'SSE_REPLY_END', data: { end_type: 3 } }]),
    undefined,
    () => {},
    undefined,
    { taskMode: true },
  )) {
    deltas.push(d)
  }
  const text = deltas.map((d) => d.content ?? '').join('')
  assert.match(text, /## 任务执行记录/)
  assert.match(text, /### 产物文件（1 个）/)
  assert.match(text, /\[plan\.md\]\(<https:\/\/cdn\.example\.com\/plan\.md\?sig=1>\)/)
  assert.match(text, /120 B/)
  assert.match(text, /uri: `tos-cn-i-x\/plan\.md`/)
})

test('getFileUrls 调 /alice/message/get_file_url 解析签名链接并拒绝空 uri', async () => {
  const calls = []
  const session = {
    json: async (path, body) => {
      calls.push({ path, body })
      return {
        code: 0,
        data: {
          file_urls: [{
            uri: 'tos-cn-i-x/a.md',
            main_url: 'https://main.example.com/a.md',
            back_url: 'https://back.example.com/a.md',
          }],
        },
      }
    },
  }
  const urls = await getFileUrls(session, ['tos-cn-i-x/a.md'], 'file')
  assert.equal(calls[0].path, GET_FILE_URL_PATH)
  assert.deepEqual(calls[0].body, { uris: ['tos-cn-i-x/a.md'], type: 'file' })
  assert.deepEqual(urls, [{
    uri: 'tos-cn-i-x/a.md',
    mainUrl: 'https://main.example.com/a.md',
    backUrl: 'https://back.example.com/a.md',
  }])

  await assert.rejects(() => getFileUrls(session, []), (err) => err.status === 400 && err.code === 'missing_file_uri')
})

test('downloadSandboxFile 直链过期 403 时自动用 uri 刷新后下载，并拦截超限和非 https 链接', async () => {
  const server = await startServer((url) => {
    if (url.includes('/expired.md')) return [403, {}, 'expired']
    if (url.includes('/plan.md')) return [200, { 'content-type': 'text/markdown; charset=utf-8' }, '# Fresh Content']
    if (url.includes('/big.txt')) return [200, { 'content-type': 'text/plain' }, 'x'.repeat(200)]
    return [404, {}, 'not found']
  }, { https: true })
  const connect = guardedFetchOptions(server, { resolve: resolveTo({}) })

  const session = {
    json: async (path, body) => {
      assert.equal(path, GET_FILE_URL_PATH)
      return {
        code: 0,
        data: {
          file_urls: [{
            uri: body.uris[0],
            main_url: publicUrl(server, '/plan.md', 'public.example.com'),
            back_url: '',
          }],
        },
      }
    },
  }

  try {
    const res = await downloadSandboxFile(session, {
      url: publicUrl(server, '/expired.md', 'public.example.com'),
      uri: 'tos-cn-i-x/plan.md',
    }, undefined, connect)
    assert.deepEqual(server.hits, ['/expired.md', '/plan.md'])
    assert.equal(res.data.toString('utf8'), '# Fresh Content')
    assert.equal(res.url, publicUrl(server, '/plan.md', 'public.example.com'))

    await assert.rejects(
      () => downloadSandboxFile(session, { url: 'http://plain.example.com/a.txt' }),
      (err) => err.status === 400 && err.code === 'invalid_file_url',
    )
    await assert.rejects(
      () => downloadSandboxFile(session, { url: publicUrl(server, '/big.txt', 'public.example.com'), maxBytes: 50 }, undefined, connect),
      (err) => err.status === 413 && err.code === 'file_too_large',
    )
    assert.deepEqual(server.hits, ['/expired.md', '/plan.md', '/big.txt'], '三次请求都被守卫放行并打到测试服务器')
  } finally {
    await server.close()
  }
})

test('downloadSandboxFile 拒绝指向本机/内网的下载地址（守卫，不发连接）', async () => {
  const server = await startServer(() => [200, {}, 'should not happen'])
  try {
    for (const url of ['https://127.0.0.1/secret', 'https://169.254.169.254/latest/meta-data', 'https://[::1]/x']) {
      await assert.rejects(
        () => downloadSandboxFile({}, { url }, undefined, connectLookupFor(server.port)),
        (err) => err.status === 400 && err.code === 'blocked_address',
        `${url} 应被拒绝`,
      )
    }
    assert.deepEqual(server.hits, [], '本机测试服务器不该收到任何连接')
  } finally {
    await server.close()
  }
})

test('listSyncFiles 与 chat() /fetch_file + /sandbox_files 路由端到端工作', async () => {
  const server = await startServer(() => [200, { 'content-type': 'text/markdown; charset=utf-8' }, '# 方案正文'], { https: true })
  _setSandboxTestConnect(guardedFetchOptions(server, { resolve: resolveTo({}) }))

  const session = {
    uid: '130221591781834',
    bot: '7338286299411103781',
    ready: async () => {},
    json: async (path, body) => {
      if (path === FILE_SYNC_GET_FILES_PATH) {
        assert.equal(body.user_id, 130221591781834)
        return {
          code: 0,
          data: {
            files: [{ name: 'sync.md', uri: 'tos-cn-i-x/sync.md' }],
            has_more: false,
            latest_file_version: 5,
            not_modified: false,
          },
        }
      }
      if (path === GET_FILE_URL_PATH) {
        return { code: 0, data: { file_urls: [{ uri: body.uris[0], main_url: publicUrl(server, '/doc.md', 'public.example.com'), back_url: '' }] } }
      }
      return {}
    },
  }

  try {
    const syncRes = await listSyncFiles(session, { localFileVersion: 4 })
    assert.equal(syncRes.latestFileVersion, 5)
    assert.equal(syncRes.files.length, 1)

    const httpFetch = await chat(session, 'https://www.doubao.com/v1/doubao/fetch_file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uri: 'tos-cn-i-x/doc.md' }),
    })
    assert.equal(httpFetch.status, 200)
    const fetchJson = await httpFetch.json()
    assert.equal(fetchJson.ok, true)
    assert.equal(fetchJson.encoding, 'utf8')
    assert.equal(fetchJson.content, '# 方案正文')

    const httpRaw = await chat(session, 'https://www.doubao.com/v1/doubao/fetch_file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: publicUrl(server, '/doc.md', 'public.example.com'), encoding: 'raw' }),
    })
    assert.equal(httpRaw.status, 200)
    assert.equal(await httpRaw.text(), '# 方案正文')

    const httpSync = await chat(session, 'https://www.doubao.com/v1/doubao/sandbox_files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(httpSync.status, 200)
    const syncJson = await httpSync.json()
    assert.equal(syncJson.ok, true)
    assert.equal(syncJson.files[0].name, 'sync.md')
  } finally {
    _setSandboxTestConnect(undefined)
    await server.close()
  }
})
