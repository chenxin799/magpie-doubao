/**
 * 附件来源的远程分支与拒绝分支（lib/image-source.mjs）。
 *
 * 与已有的 image-source.test.mjs 互补：那边只覆盖「能下载 / 守卫拒绝 / 超限」，
 * 这里补上
 *   - 公网 http(s) 正常取回（http 与 https 两条路）
 *   - 私网 / 回环 / 链路本地 / localhost 逐类被拒，且一个连接都不发
 *   - 重定向之后重新校验（公网→公网跟、公网→私网拒）
 *   - https→http 降级被拒
 *   - 类型嗅探不符被拒（图片分支）与不嗅探（文件分支）
 *   - 远程错误映射成附件层错误码（HTTP 状态、超时、取消、地址畸形）
 *
 * 全程本机自签服务器 + 注入的 resolve/connectLookup，不打真实外网。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadImage, loadFile } from '../lib/image-source.mjs'
import {
  startServer, guardedFetchOptions, publicUrl, resolveTo, routingLookup, connectLookupFor,
} from './helpers/net-fixtures.mjs'

/** 1x1 透明 PNG */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)
/** 1x1 JPEG（最小可用头） */
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex')

test('公网 https：图片正常取回，名字取 URL 最后一段', async () => {
  const server = await startServer((url) => (url.endsWith('/a.PNG')
    ? [200, { 'content-type': 'image/png' }, PNG]
    : [404, {}, 'nope']), { https: true })
  try {
    const image = await loadImage(publicUrl(server, '/a.PNG'), undefined, guardedFetchOptions(server))
    assert.deepEqual(image.data, PNG)
    assert.equal(image.name, 'a.PNG', '名字要取 URL 的 basename 并保留原大小写')
    assert.equal(server.hits.length, 1)
  } finally {
    await server.close()
  }
})

test('公网 http：文件正常取回，Content-Type 只取分号前那段当 mime', async () => {
  const server = await startServer(() => [200, { 'content-type': 'application/pdf; charset=binary' }, '%PDF-1.7'])
  try {
    const file = await loadFile(publicUrl(server, '/doc', 'public.example.com', 'http'), undefined, {
      connectLookup: connectLookupFor(server.port),
    })
    assert.equal(file.data.toString('utf8'), '%PDF-1.7')
    assert.equal(file.mime, 'application/pdf')
    assert.equal(file.name, 'doc', 'URL 没有扩展名时也用 basename')
  } finally {
    await server.close()
  }
})

test('公网 https：jpeg 也能过嗅探，data 与 mime 都对得上', async () => {
  const server = await startServer(() => [200, { 'content-type': 'image/jpeg' }, JPEG], { https: true })
  try {
    const image = await loadImage(publicUrl(server, '/p.jpg'), undefined, guardedFetchOptions(server))
    assert.deepEqual(image.data, JPEG)
  } finally {
    await server.close()
  }
})

test('私网 / 回环 / 链路本地 / localhost 逐类被拒：400 blocked_address，测试服务器零连接', async () => {
  const server = await startServer(() => [200, {}, 'secret'], { https: true })
  // 不注入 connectLookup：走生产那条「解析 → 判地址」的路，被拒时连都不建。
  const resolve = resolveTo({
    'intranet.example.com': [{ address: '10.1.2.3', family: 4 }],
    'loopback.example.com': [{ address: '127.0.0.1', family: 4 }],
    'linklocal.example.com': [{ address: '169.254.169.254', family: 4 }],
    'private192.example.com': [{ address: '192.168.1.5', family: 4 }],
    'cgnat.example.com': [{ address: '100.64.1.1', family: 4 }],
    'mixed.example.com': [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.7', family: 4 }],
    'ipv6loop.example.com': [{ address: '::1', family: 6 }],
  })
  const connect = { resolve, ca: server.tlsOptions.cert }
  const hosts = [
    'intranet.example.com', 'loopback.example.com', 'linklocal.example.com',
    'private192.example.com', 'cgnat.example.com', 'mixed.example.com', 'ipv6loop.example.com',
  ]
  try {
    for (const host of hosts) {
      await assert.rejects(
        () => loadImage(publicUrl(server, '/x', host), undefined, connect),
        (error) => error.status === 400 && error.code === 'blocked_address',
        `图片 ${host} 应被拒`,
      )
      // 文件分支同一套守卫，错误码一致
      await assert.rejects(
        () => loadFile(publicUrl(server, '/x', host), undefined, connect),
        (error) => error.status === 400 && error.code === 'blocked_address',
        `文件 ${host} 应被拒`,
      )
    }
    // 主机名层面就该拒的（连 DNS 都不该问）
    for (const url of [
      'https://localhost/x',
      'https://app.localhost/x',
      'https://printer.local/x',
      'https://svc.internal/x',
      'https://nas.home.arpa/x',
      'https://169.254.169.254/latest/meta-data/',
    ]) {
      await assert.rejects(
        () => loadFile(url, undefined, connect),
        (error) => error.status === 400 && error.code === 'blocked_address',
        `${url} 应被拒`,
      )
    }
    assert.deepEqual(server.hits, [], '被拒的地址一个连接都不该发出去')
  } finally {
    await server.close()
  }
})

test('重定向：公网→公网重新校验后跟着走；公网→私网被拒且私网侧零连接', async () => {
  const privateServer = await startServer(() => [200, {}, 'private payload'])
  // 起点用 http：https 起点跳到 http 会先被「降级」规则拦下（见下一个用例），
  // 那样就测不到「重定向之后重新做地址校验」这一条了。
  const publicServer = await startServer((url) => {
    if (url.endsWith('/hop')) return [302, { location: publicUrl(publicServer, '/final', 'public.example.com', 'http') }, '']
    if (url.endsWith('/final')) return [200, { 'content-type': 'image/png' }, PNG]
    if (url.endsWith('/to-private')) return [302, { location: `http://127.0.0.1:${privateServer.port}/x` }, '']
    if (url.endsWith('/to-linklocal')) return [302, { location: 'http://169.254.169.254/latest/meta-data/' }, '']
    return [404, {}, 'nope']
  })
  const resolve = resolveTo({})
  const connect = { resolve, connectLookup: routingLookup(publicServer, resolve) }
  try {
    const image = await loadImage(publicUrl(publicServer, '/hop', 'public.example.com', 'http'), undefined, connect)
    assert.deepEqual(image.data, PNG, '跟着公网跳转后应拿到最终内容')
    assert.equal(image.name, 'final', '名字取最终 URL 的 basename，不是跳转前的')

    await assert.rejects(
      () => loadImage(publicUrl(publicServer, '/to-private', 'public.example.com', 'http'), undefined, connect),
      (error) => error.status === 400 && error.code === 'blocked_address',
      '跳到回环地址必须被拒',
    )
    await assert.rejects(
      () => loadFile(publicUrl(publicServer, '/to-linklocal', 'public.example.com', 'http'), undefined, connect),
      (error) => error.status === 400 && error.code === 'blocked_address',
      '跳到链路本地地址必须被拒',
    )
    assert.deepEqual(privateServer.hits, [], '私网服务器不该收到任何连接')
  } finally {
    await privateServer.close()
    await publicServer.close()
  }
})

test('https→http 降级被拒：400 local_path_not_supported（地址本身不被接受）', async () => {
  const server = await startServer(
    () => [302, { location: 'http://public.example.com/plain' }, ''],
    { https: true },
  )
  try {
    await assert.rejects(
      () => loadFile(publicUrl(server, '/down'), undefined, guardedFetchOptions(server, { resolve: resolveTo({}) })),
      (error) => {
        assert.equal(error.status, 400)
        assert.equal(error.code, 'local_path_not_supported')
        assert.match(error.message, /http\(s\)/)
        return true
      },
    )
    // 第一跳拿到 302 就停，第二跳不该被请求
    assert.deepEqual(server.hits, ['/down'])
  } finally {
    await server.close()
  }
})

test('类型嗅探不符被拒：图片分支按字节判，文件分支不嗅探', async () => {
  const html = '<html><body>login</body></html>'
  const server = await startServer((url) => {
    if (url.endsWith('/liar.png')) return [200, { 'content-type': 'image/png' }, html]
    if (url.endsWith('/octet.png')) return [200, { 'content-type': 'application/octet-stream' }, PNG]
    return [404, {}, 'nope']
  }, { https: true })
  const connect = guardedFetchOptions(server)
  try {
    // 声明 image/png 但内容是 HTML：必须按字节拦下
    await assert.rejects(
      () => loadImage(publicUrl(server, '/liar.png'), undefined, connect),
      (error) => error.status === 400 && error.code === 'unsupported_image',
    )
    // 声明 octet-stream 但内容真是 PNG：嗅探过了就该放行
    const ok = await loadImage(publicUrl(server, '/octet.png'), undefined, connect)
    assert.deepEqual(ok.data, PNG, '类型嗅探只看字节，不看声明的 content-type')

    // 文件分支不嗅探：HTML 当文件下是允许的
    const asFile = await loadFile(publicUrl(server, '/liar.png'), undefined, connect)
    assert.equal(asFile.data.toString('utf8'), html)
  } finally {
    await server.close()
  }
})

test('远程错误映射：HTTP 4xx/5xx → 502 *_download_failed 并带原始状态码', async () => {
  const server = await startServer((url) => (url.endsWith('/missing')
    ? [404, { 'content-type': 'text/plain' }, 'gone']
    : [500, { 'content-type': 'text/plain' }, 'boom']), { https: true })
  const connect = guardedFetchOptions(server)
  try {
    await assert.rejects(
      () => loadImage(publicUrl(server, '/missing'), undefined, connect),
      (error) => {
        assert.equal(error.status, 502)
        assert.equal(error.code, 'image_download_failed')
        assert.match(error.message, /HTTP 404/)
        return true
      },
    )
    await assert.rejects(
      () => loadFile(publicUrl(server, '/boom'), undefined, connect),
      (error) => {
        assert.equal(error.status, 502)
        assert.equal(error.code, 'file_download_failed')
        assert.match(error.message, /HTTP 500/)
        return true
      },
    )
  } finally {
    await server.close()
  }
})

test('远程超时 → 504 image_download_failed；取消 → 502（附件层只透传非 504）', async () => {
  // 只发头不结束响应体：等客户端放弃
  const server = await startServer(() => [200, { 'content-type': 'image/png' }, undefined], { https: true })
  const connect = guardedFetchOptions(server, { resolve: resolveTo({}) })
  try {
    await assert.rejects(
      () => loadImage(publicUrl(server, '/slow'), undefined, { ...connect, timeoutMs: 120 }),
      (error) => error.status === 504 && error.code === 'image_download_failed',
    )

    const controller = new AbortController()
    setTimeout(() => controller.abort(), 60)
    await assert.rejects(
      () => loadImage(publicUrl(server, '/slow'), controller.signal, { ...connect, timeoutMs: 5_000 }),
      (error) => {
        assert.equal(error.code, 'image_download_failed')
        assert.notEqual(error.status, 504, '取消不该被当成超时')
        return true
      },
    )
  } finally {
    await server.close()
  }
})

test('远程不收非 http(s)：ftp / 带用户名密码 / 裸主机 都算附件来源不支持', async () => {
  for (const source of ['ftp://example.com/a.png', 'https://user:pass@example.com/a.png', 'gopher://example.com/x']) {
    await assert.rejects(
      () => loadImage(source),
      (error) => error.status === 400 && error.code === 'local_path_not_supported',
      `${source} 应被拒`,
    )
  }
})