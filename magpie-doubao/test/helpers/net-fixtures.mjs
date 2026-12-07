/**
 * 测试用的公共小件：本机 HTTP/HTTPS 服务器 + 注入用 lookup。
 *
 * 守卫的放行路径必须真的走一遍「解析 → 判地址 → 钉住地址连过去」，
 * 不能把 fetch 整个换掉。所以测试里给一个假主机名（public.example.com），
 * 由注入的 resolve 把它解析成公网 IP，再由 connectLookup 把连接导到
 * 本机测试服务器；生产路径的 lookup 一行没换。
 *
 * 用 HTTPS 是因为沙箱产物下载只收 https；证书是 test/fixtures/tls 下的
 * 自签证书，测试里显式传入，不碰全局 NODE_TLS_REJECT_UNAUTHORIZED。
 */
import { createServer as createHttpServer } from 'node:http'
import { makeGuardedLookup } from '../../lib/net-guard.mjs'
import { createServer as createHttpsServer } from 'node:https'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const TLS = new URL('./../fixtures/tls/', import.meta.url)
const tlsOptions = {
  key: readFileSync(fileURLToPath(new URL('test-key.pem', TLS))),
  cert: readFileSync(fileURLToPath(new URL('test-cert.pem', TLS))),
}

/** 启动一个只在 127.0.0.1 上的测试服务器；`route(pathname, request)` 返回 [status, headers, body] */
export async function startServer(route, { https = false } = {}) {
  const hits = []
  const handler = (req, res) => {
    hits.push(req.url)
    const [status, headers, body] = route(req.url, req)
    res.writeHead(status, headers)
    // body 为 undefined 表示「只发头、不结束」，用来测超时与取消
    if (body !== undefined) res.end(body)
  }
  const server = https ? createHttpsServer(tlsOptions, handler) : createHttpServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    hits,
    port,
    url: `${https ? 'https' : 'http'}://127.0.0.1:${port}`,
    tlsOptions,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** 把任意主机名的连接导到本机端口 */
export function connectLookupFor(port) {
  return function connectLookup(_hostname, options, callback) {
    const done = typeof options === 'function' ? options : callback
    const opts = typeof options === 'function' ? {} : (options ?? {})
    if (opts.all) done(null, [{ address: '127.0.0.1', family: 4 }])
    else done(null, '127.0.0.1', 4)
  }
}

/** 假 resolve：把给定主机名解析成指定结果（默认解析成公网地址） */
export function resolveTo(map, fallback = [{ address: '8.8.8.8', family: 4 }]) {
  return async (hostname) => (Object.hasOwn(map, hostname) ? map[hostname] : fallback)
}

/** 让 fetchPublicBytes 走本机测试服务器（https + 自签证书 + 注入 lookup） */
export function guardedFetchOptions(server, extra = {}) {
  return {
    connectLookup: connectLookupFor(server.port),
    ca: server.tlsOptions.cert,
    ...extra,
  }
}

/**
 * 生产形态的 lookup + 只把「公网测试主机名」导到本机：
 * 其余主机名一律走真正的守卫（解析 → 判地址），这样重定向之后的跳也会过校验。
 */
export function routingLookup(server, resolve, publicHost = 'public.example.com') {
  const guarded = makeGuardedLookup(resolve)
  const local = connectLookupFor(server.port)
  return function routing(hostname, options, callback) {
    const done = typeof options === 'function' ? options : callback
    const opts = typeof options === 'function' ? {} : (options ?? {})
    return hostname === publicHost ? local(hostname, opts, done) : guarded(hostname, opts, done)
  }
}

/**
 * 指向本机测试服务器的「公网」URL：主机名是假的（由注入的 resolve 判成公网），
 * 端口要真的写上——lookup 只换地址，不换端口。
 */
export function publicUrl(server, path = '/', host = 'public.example.com', protocol = 'https') {
  return `${protocol}://${host}:${server.port}${path}`
}