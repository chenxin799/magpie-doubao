import test from 'node:test'
import assert from 'node:assert/strict'
import { DesktopSession } from '../../magpie-doubao/lib/session.mjs'
import { createCatalog } from '../catalog.mjs'

/**
 * AC3：/v1/models 复用插件会话里已有的 300 秒目录缓存。
 *
 * 这里不铺假 session：真的 DesktopSession.models() 才是缓存的所在地，
 * 用假对象测「有没有命中」等于自己骗自己。
 */

function catalogSession(hits) {
  const fetcher = async (url) => {
    const path = new URL(url).pathname
    hits.push(path)
    if (path.includes('/passport/account/info')) return Response.json({ data: { user_id_str: 'u1', screen_name: 'me' } })
    if (path.includes('/alice/user/launch')) return Response.json({ data: { assistant_bot_id: '123', config: { web_id: '9' } } })
    if (path.includes('brief_list')) {
      return Response.json({ data: { menuConfV2: { mode_list: { item_list: [{
        mode_id: '3',
        agent_mode: 1,
        default_conversation_mode: 'office',
        model_list: { item_list: [{
          key: 'person-kimi-k3-261111',
          name: 'Kimi K3',
          item_id: 10001,
          agent_mode: 1,
          model_extra_params: { total_window_size: '300000' },
          reasoning_effort_config: { option_list: [{ level: 5 }], default_level: 5 },
          tag_list: [{ text: '1.48x' }],
        }] },
      }] } } } })
    }
    return new Response('<html></html>', { headers: { 'content-type': 'text/html' } })
  }
  return new DesktopSession({ uid: 'u1', bot: '123' }, {
    fetcher,
    importer: async () => ({ profile: 'pasted', cookies: [], clientInfo: {}, clientVersion: '' }),
  })
}

test('/v1/models 命中插件会话缓存后不再打上游，返回结构不变', async () => {
  const hits = []
  const session = catalogSession(hits)
  const catalog = createCatalog(() => session.models())

  const first = await catalog()
  const afterFirst = hits.length
  assert.ok(afterFirst > 0, '第一次必须真的打上游')

  const second = await catalog()
  assert.equal(hits.length, afterFirst, '缓存命中时不该再打上游')
  assert.deepEqual(second, first, '缓存命中返回的列表必须与第一次一致')

  // 返回结构逐字段锁住：改名会直接改坏下游客户端。
  assert.equal(second.object, 'list')
  const entry = second.data.find((m) => m.id === 'doubao-kimi-k3')
  assert.ok(entry, 'id 必须带 doubao- 前缀')
  assert.deepEqual(Object.keys(entry).sort(), ['context', 'created', 'id', 'name', 'object', 'owned_by', 'rate'])
  assert.equal(entry.object, 'model')
  assert.equal(entry.owned_by, 'doubao')
  assert.equal(entry.created, 0)
  assert.equal(entry.name, 'Kimi K3')
})

test('与对话共用同一个会话：对话刚拉过目录，/v1/models 不必再打上游', async () => {
  const hits = []
  const session = catalogSession(hits)
  const catalog = createCatalog(() => session.models())

  // 普通对话路径（插件 provider.models 钩子）先拿了一次目录。
  await session.models(undefined, true)
  const afterWarm = hits.length

  await catalog()
  assert.equal(hits.length, afterWarm, '/v1/models 必须复用对话刚拉过的缓存')
})

test('刷新失败时退回上一次成功的目录，首次就失败则照旧抛错', async () => {
  const entries = new Map([['m1', { name: 'M1', rate: 0.01, context: 256_000 }]])
  let mode = 'ok'
  let calls = 0
  const catalog = createCatalog(async () => {
    calls++
    if (mode === 'explode') throw new Error('upstream down')
    if (mode === 'mutate') return new Map([['m2', { name: 'M2', rate: 0.02, context: 300_000 }]])
    return entries
  })

  const good = await catalog()
  assert.equal(good.data[0].id, 'doubao-m1')

  mode = 'explode'
  assert.deepEqual(await catalog(), good, '刷新失败必须退回旧目录')
  assert.equal(calls, 2)

  mode = 'mutate'
  const fresh = await catalog()
  assert.equal(fresh.data[0].id, 'doubao-m2', '刷新成功要用新目录')

  const firstFails = createCatalog(async () => { throw new Error('upstream down') })
  await assert.rejects(() => firstFails(), /upstream down/)
})