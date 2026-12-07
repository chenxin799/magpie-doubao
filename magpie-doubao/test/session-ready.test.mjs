import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * session.ready() 的重读节奏：重新登录写的是保管库，已建好的会话对象要重新
 * initialize() 一次才会用上新 Cookie。TTL 太长会让新 Cookie 迟迟不生效。
 */

const vault = await mkdtemp(join(tmpdir(), 'session-ready-vault-'))
const cache = await mkdtemp(join(tmpdir(), 'session-ready-cache-'))
process.env.DOUBAO_WORK_VAULT = vault
process.env.DOUBAO_WORK_CACHE = cache

const { DesktopSession, READY_TTL_MS } = await import('../lib/session.mjs')
const { saveAccount } = await import('../lib/vault.mjs')

/** 一个按 Cookie 里的 sessionid 认账号的假上游；记下用过哪份 cookie。 */
function fakeUpstream() {
  const seen = []
  const fetcher = async (url, init = {}) => {
    const path = new URL(url).pathname
    const cookie = new Headers(init.headers).get('cookie') ?? ''
    const sessionid = /sessionid=([^;]*)/.exec(cookie)?.[1] ?? ''
    seen.push({ path, sessionid })
    if (path.includes('/passport/account/info')) {
      return Response.json({ code: 0, data: { user_id_str: 'u1', screen_name: sessionid } })
    }
    if (path.includes('/alice/user/launch')) {
      return Response.json({ code: 0, data: { assistant_bot_id: '777', config: { web_id: '9' } } })
    }
    return Response.json({ code: 0, data: {} })
  }
  return { fetcher, seen }
}

async function saveCookies(value) {
  await saveAccount({
    uid: 'u1', name: 'tester', profile: 'pasted', bot: '777',
    clientInfo: { webId: '9', deviceId: '9', teaUuid: '9' },
    clientVersion: '2.38.20',
    cookies: [{ name: 'sessionid', value, domain: 'doubao.com', path: '/', expires: 0, secure: true }],
  })
}

test('TTL 内不重读保管库，超过 TTL 会重新读一次（15 秒）', async () => {
  await saveCookies('old-cookie')
  const upstream = fakeUpstream()
  const session = new DesktopSession({ uid: 'u1', bot: '777' }, { fetcher: upstream.fetcher })

  await session.ready()
  assert.equal(session.name, 'old-cookie')
  const callsAfterFirst = upstream.seen.length

  // TTL 内：不重读，也不打上游
  await session.ready()
  assert.equal(upstream.seen.length, callsAfterFirst, 'TTL 内不该重读')

  // 重新登录：保管库写成新 Cookie
  await saveCookies('new-cookie')
  // 把 readyAt 往回拨到 TTL 之外（等价于真的等了 15 秒，但不真的睡）
  session.readyAt = Date.now() - READY_TTL_MS - 1
  await session.ready()
  assert.equal(session.name, 'new-cookie', '超过 TTL 后应读到新 Cookie')
  assert.ok(
    upstream.seen.slice(callsAfterFirst).some((call) => call.sessionid === 'new-cookie'),
    '重新 initialize 必须用保管库里的新 Cookie 打上游',
  )
})

test('真实时钟：重新登录后 TTL 内 session.ready() 读到新 Cookie（AC3）', { timeout: 10_000 }, async () => {
  await saveCookies('old-cookie')
  const upstream = fakeUpstream()
  const session = new DesktopSession({ uid: 'u1', bot: '777' }, { fetcher: upstream.fetcher })
  await session.ready()
  assert.equal(session.name, 'old-cookie')

  // 重新登录：保管库换成新 Cookie（已有会话对象不知道）
  await saveCookies('new-cookie')

  // 把 readyAt 拨到「再过 300ms 就到 TTL」——等价于会话已经建了一会儿，
  // 不真睡满 15 秒，但判据仍走真实时钟。
  const wait = 300
  session.readyAt = Date.now() - (READY_TTL_MS - wait)

  // TTL 还没到：不能因为重新登录就立刻重读（否则等于没有 TTL）
  await session.ready()
  assert.equal(session.name, 'old-cookie', 'TTL 内不该重读保管库')

  // 等到 TTL 到点后必须读到新 Cookie，且新 Cookie 真的用在了上游请求上
  await new Promise((resolve) => setTimeout(resolve, wait + 50))
  await session.ready()
  assert.equal(session.name, 'new-cookie', '超过 TTL 后应读到重新登录写入的新 Cookie')
  assert.ok(
    upstream.seen.some((call) => call.sessionid === 'new-cookie'),
    '新的 initialize 必须用保管库里的新 Cookie 打上游',
  )
})

test('TTL 是 15 秒，不再是 60 秒', () => {
  assert.equal(READY_TTL_MS, 15_000)
})

test('并发 ready() 只 initialize 一次', async () => {
  await saveCookies('old-cookie')
  const upstream = fakeUpstream()
  const session = new DesktopSession({ uid: 'u1', bot: '777' }, { fetcher: upstream.fetcher })
  await Promise.all([session.ready(), session.ready(), session.ready()])
  const identityCalls = upstream.seen.filter((call) => call.path.includes('/passport/account/info')).length
  assert.equal(identityCalls, 1, '三个并发 ready 只应 initialize 一次')
})

test('清理', async () => {
  await rm(vault, { recursive: true, force: true })
  await rm(cache, { recursive: true, force: true })
})
