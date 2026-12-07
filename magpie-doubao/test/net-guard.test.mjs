/**
 * 公网守卫（lib/net-guard.mjs）的单元与接线测试。
 *
 * 放行路径走真实生产代码：URL → 主机名/字面量校验 → 注入的 resolve 解析 →
 * makeGuardedLookup 判地址 → 连接建在判过的 IP 上。测试里只把「连接指向哪台
 * 机器」换成本机测试服务器（connectLookup），以及为自签证书提供 CA。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isPublicAddress, makeGuardedLookup, fetchPublicBytes, FetchGuardError } from '../lib/net-guard.mjs'
import { startServer, connectLookupFor, guardedFetchOptions, publicUrl, resolveTo, routingLookup } from './helpers/net-fixtures.mjs'

test('isPublicAddress：IPv4 拒绝列表每段各取一个，公网地址放行', () => {
  const blocked = [
    '0.0.0.0',          // 0.0.0.0/8
    '10.1.2.3',         // 10/8
    '100.64.0.1',       // 100.64/10
    '127.0.0.1',        // 127/8
    '169.254.169.254',  // 169.254/16（云元数据）
    '172.16.0.1',       // 172.16/12
    '172.31.255.255',
    '192.0.0.8',        // 192.0.0/24
    '192.0.2.1',        // TEST-NET-1
    '192.31.196.1',     // AS112
    '192.52.193.1',     // AMT
    '192.88.99.1',      // 6to4 anycast
    '192.168.1.1',      // 192.168/16
    '192.175.48.1',     // AS112 直连委派
    '198.18.0.1',       // 198.18/15
    '198.19.255.255',
    '198.51.100.1',     // TEST-NET-2
    '203.0.113.1',      // TEST-NET-3
    '224.0.0.1',        // 224/4
    '240.0.0.1',        // 240/4
    '255.255.255.255',
  ]
  for (const address of blocked) {
    assert.equal(isPublicAddress(address, 4), false, `${address} 应被拒`)
    assert.equal(isPublicAddress(address), false, `${address} 不传 family 也应被拒`)
  }
  for (const address of ['8.8.8.8', '1.1.1.1']) {
    assert.equal(isPublicAddress(address, 4), true, `${address} 应放行`)
    assert.equal(isPublicAddress(address), true)
  }
})

test('isPublicAddress：IPv6 只收 2000::/3，并拒掉其中的例外段', () => {
  const blocked = [
    '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1',
    '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::',
    '2001::1', '2001:20::1', '2001:db8::1', '2620:4f:8000::1', '3fff::1',
    '[fe80::1%eth0]',
  ]
  for (const address of blocked) {
    assert.equal(isPublicAddress(address, 6), false, `${address} 应被拒`)
    assert.equal(isPublicAddress(address), false, `${address} 不传 family 也应被拒`)
  }
  for (const address of ['2606:4700:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(isPublicAddress(address, 6), true, `${address} 应放行`)
    assert.equal(isPublicAddress(address), true)
  }
})

test('isPublicAddress：IPv4-mapped / NAT64 / 6to4 按内嵌 IPv4 判', () => {
  assert.equal(isPublicAddress('::ffff:8.8.8.8'), false, 'IPv4-mapped 一律拒')
  assert.equal(isPublicAddress('2002:0808:0808::'), true, '6to4 内嵌 8.8.8.8')
  assert.equal(isPublicAddress('2002:c0a8:0101::'), false, '6to4 内嵌 192.168.1.1')
  assert.equal(isPublicAddress('64:ff9b::10.0.0.1'), false, 'NAT64 内嵌 10.0.0.1')
  assert.equal(isPublicAddress('64:ff9b::8.8.8.8'), false, 'NAT64 不在 2000::/3，一律拒')
  assert.equal(isPublicAddress('::ffff:10.0.0.1', 6), false)
})

test('主机名形式：URL 归一后的十进制/十六进制/缩写一律被挡', async () => {
  const forms = [
    'http://localhost/',
    'http://localhost./',
    'http://foo.local/',
    'http://foo.local./',
    'http://box.internal/',
    'http://printer.home.arpa/',
    'http://2130706433/',
    'http://0x7f.1/',
    'http://0177.0.0.1/',
    'http://127.1/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::1]/',
    'http://[fe80::1]/',
    'http://0/',
    'http://169.254.169.254/latest/meta-data',
  ]
  for (const url of forms) {
    await assert.rejects(
      () => fetchPublicBytes(url, { connectLookup: () => { throw new Error('不该走到连接这一步') } }),
      (error) => {
        assert.ok(error instanceof FetchGuardError, `${url} 应抛 FetchGuardError`)
        assert.equal(error.status, 400, `${url} 应是 400`)
        return true
      },
      `${url} 必须被拒`,
    )
  }
})

test('协议与凭据：file://、ftp://、带用户名密码的 URL、非 URL 字符串被拒', async () => {
  const cases = [
    ['file:///etc/passwd', 'invalid_url'],
    ['ftp://example.com/x', 'invalid_url'],
    ['gopher://example.com/x', 'invalid_url'],
    ['https://user:pass@example.com/x', 'invalid_url'],
    ['https://user@example.com/x', 'invalid_url'],
    ['not a url', 'invalid_url'],
    ['', 'invalid_url'],
  ]
  for (const [url, code] of cases) {
    await assert.rejects(
      () => fetchPublicBytes(url, { connectLookup: () => { throw new Error('不该连') } }),
      (error) => error instanceof FetchGuardError && error.code === code && error.status === 400,
      `${url} 应被拒（${code}）`,
    )
  }
})

test('makeGuardedLookup：任一结果非公网就整次拒绝，且不回调地址', async () => {
  const calls = []
  const lookup = makeGuardedLookup(async (hostname) => {
    calls.push(hostname)
    if (hostname === 'mixed.example.com') {
      return [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]
    }
    if (hostname === 'v6.example.com') return [{ address: '::1', family: 6 }]
    if (hostname === 'empty.example.com') return []
    return [{ address: '8.8.8.8', family: 4 }]
  })

  const call = (hostname, options) => new Promise((resolve) => {
    lookup(hostname, options, (error, address, family) => resolve({ error, address, family }))
  })

  for (const hostname of ['mixed.example.com', 'v6.example.com']) {
    const { error, address } = await call(hostname, { all: true })
    assert.ok(error instanceof FetchGuardError, `${hostname} 应报错`)
    assert.equal(error.code, 'blocked_address')
    assert.equal(address, undefined, '被拒时不该回调地址')
  }
  const empty = await call('empty.example.com', { all: true })
  assert.equal(empty.error.code, 'ENOTFOUND')

  const all = await call('ok.example.com', { all: true })
  assert.equal(all.error, null)
  assert.deepEqual(all.address, [{ address: '8.8.8.8', family: 4 }])

  const single = await call('ok.example.com', {})
  assert.equal(single.error, null)
  assert.equal(single.address, '8.8.8.8')
  assert.equal(single.family, 4)
  assert.ok(calls.includes('mixed.example.com') && calls.includes('ok.example.com'))
})

test('放行路径：远程文件能下载、PNG 能过、text/plain 被拒、超 maxBytes 被拒', async () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const server = await startServer((url) => {
    if (url.endsWith('/file.txt')) return [200, { 'content-type': 'text/plain' }, 'hello']
    if (url.endsWith('/pic.png')) return [200, { 'content-type': 'image/png' }, png]
    if (url.endsWith('/plain.txt')) return [200, { 'content-type': 'text/plain' }, 'x'.repeat(200)]
    return [404, {}, 'nope']
  })
  const options = guardedFetchOptions(server, { resolve: resolveTo({}) })
  try {
    const file = await fetchPublicBytes(publicUrl(server, '/file.txt', 'public.example.com', 'http'), options)
    assert.equal(file.data.toString('utf8'), 'hello')
    assert.equal(file.contentType, 'text/plain')

    const image = await fetchPublicBytes(publicUrl(server, '/pic.png', 'public.example.com', 'http'), options)
    assert.deepEqual(image.data, png)

    await assert.rejects(
      () => fetchPublicBytes(publicUrl(server, '/plain.txt', 'public.example.com', 'http'), { ...options, maxBytes: 20 }),
      (e) => e.code === 'too_large' && e.status === 400,
    )
  } finally {
    await server.close()
  }
})

test('拦截路径：解析到私网/环回等地址的域名一律被拒，测试服务器收不到连接', async () => {
  const server = await startServer(() => [200, {}, 'secret'])
  const blocked = {
    'r127.example.com': [{ address: '127.0.0.1', family: 4 }],
    'r10.example.com': [{ address: '10.1.2.3', family: 4 }],
    'r169.example.com': [{ address: '169.254.169.254', family: 4 }],
    'r192.example.com': [{ address: '192.168.1.1', family: 4 }],
    'r172.example.com': [{ address: '172.16.0.1', family: 4 }],
    'rcg.example.com': [{ address: '100.64.0.1', family: 4 }],
    'r000.example.com': [{ address: '0.0.0.0', family: 4 }],
    'rv6loop.example.com': [{ address: '::1', family: 6 }],
    'rv6ula.example.com': [{ address: 'fc00::1', family: 6 }],
    'rv6ll.example.com': [{ address: 'fe80::1', family: 6 }],
    'rmapped.example.com': [{ address: '::ffff:127.0.0.1', family: 6 }],
    'r6to4.example.com': [{ address: '2002:7f00:1::', family: 6 }],
    'rnat64.example.com': [{ address: '64:ff9b::7f00:1', family: 6 }],
  }
  const resolve = resolveTo(blocked)
  try {
    for (const hostname of Object.keys(blocked)) {
      await assert.rejects(
        () => fetchPublicBytes(publicUrl(server, '/x', hostname, 'http'), { resolve }),
        (e) => e instanceof FetchGuardError && e.code === 'blocked_address' && e.status === 400,
        `${hostname} 应被守卫拦下`,
      )
    }
    assert.deepEqual(server.hits, [], '本机测试服务器不该收到任何连接')
  } finally {
    await server.close()
  }
})

test('重定向：公网→私网被拒且私网服务器没收到连接；公网→公网能跟；超跳数被拒；https→http 降级被拒', async () => {
  const private1 = await startServer(() => [200, {}, 'private payload'])
  const private2 = await startServer(() => [200, {}, 'private payload'])

  const publicServer = await startServer((url) => {
    if (url.includes('/to-private-host')) return [302, { location: publicUrl(private1, '/x', 'intranet.example.com', 'http') }, '']
    if (url.includes('/to-private-ip')) return [302, { location: `http://127.0.0.1:${private2.port}/x` }, '']
    if (url.includes('/to-public')) return [302, { location: publicUrl(publicServer, '/final', 'public.example.com', 'http') }, '']
    if (url.includes('/final')) return [200, { 'content-type': 'text/plain' }, 'final body']
    if (url.includes('/loop')) return [302, { location: publicUrl(publicServer, '/loop', 'public.example.com', 'http') }, '']
    return [404, {}, 'nope']
  })
  // 起点与后续每一跳都经过真正的守卫：public.example.com 导到本机，其余按注入的 DNS 判
  const resolve = resolveTo({ 'intranet.example.com': [{ address: '10.1.2.3', family: 4 }] })
  const options = { resolve, connectLookup: routingLookup(publicServer, resolve) }

  try {
    await assert.rejects(
      () => fetchPublicBytes(publicUrl(publicServer, '/to-private-host', 'public.example.com', 'http'), options),
      (e) => e.code === 'blocked_address' && e.status === 400,
      '跳到解析到私网的域名应被拒',
    )
    await assert.rejects(
      () => fetchPublicBytes(publicUrl(publicServer, '/to-private-ip', 'public.example.com', 'http'), options),
      (e) => e.code === 'blocked_address' && e.status === 400,
      '跳到 127.0.0.1 应被拒',
    )
    assert.deepEqual(private1.hits, [], '私网服务器不该收到连接')
    assert.deepEqual(private2.hits, [])

    const followed = await fetchPublicBytes(publicUrl(publicServer, '/to-public', 'public.example.com', 'http'), options)
    assert.equal(followed.data.toString('utf8'), 'final body')
    assert.match(followed.finalUrl, /\/final$/)

    await assert.rejects(
      () => fetchPublicBytes(publicUrl(publicServer, '/loop', 'public.example.com', 'http'), { ...options, maxRedirects: 2 }),
      (e) => e.code === 'too_many_redirects' && e.status === 502,
    )
  } finally {
    await private1.close()
    await private2.close()
    await publicServer.close()
  }

  // https → http 降级：直接拒绝
  const httpsServer = await startServer(() => [302, { location: 'http://public.example.com/x' }, ''], { https: true })
  try {
    await assert.rejects(
      () => fetchPublicBytes(publicUrl(httpsServer, '/downgrade', 'public.example.com', 'https'), {
        resolve: resolveTo({}),
        connectLookup: connectLookupFor(httpsServer.port),
        ca: httpsServer.tlsOptions.cert,
      }),
      (e) => e.code === 'invalid_url' && e.status === 400,
    )
    assert.deepEqual(httpsServer.hits, ['/downgrade'])
  } finally {
    await httpsServer.close()
  }
})

test('超时与取消：timeout 504、aborted 499', async () => {
  // 只发头、不结束响应：等客户端自己放弃
  const server = await startServer(() => [200, { 'content-type': 'text/plain' }, undefined])
  const options = guardedFetchOptions(server, { resolve: resolveTo({}) })
  try {
    await assert.rejects(
      () => fetchPublicBytes(publicUrl(server, '/x', 'public.example.com', 'http'), { ...options, timeoutMs: 120 }),
      (e) => e.code === 'timeout' && e.status === 504,
    )
    const controller = new AbortController()
    const pending = fetchPublicBytes(publicUrl(server, '/x', 'public.example.com', 'http'), {
      ...options,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 50)
    await assert.rejects(pending, (e) => e.code === 'aborted' && e.status === 499)
  } finally {
    await server.close()
  }
})