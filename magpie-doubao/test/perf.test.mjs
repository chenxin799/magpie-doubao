import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 性能优化回归测试（2026-12-05）。
 *
 * 线上基线（Node 直调）：普通对话 12.7s（sessionReady 1.7s、models 3.4s、
 * leaseBegin 9.6s）、工作任务 23.6s、6MB 上传 157s（上传 125.8s）。
 * 下面四项只改并行/缓存/调度，不改行为、错误处理与上游请求形状。
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 「并行」的判据。
 *
 * 并行这个事实由 counter.maxActive() === 2 直接断言——它证明的是两路请求真的
 * 同时在途，而不是靠秒表推断出来的。耗时断言只用来兜「实现退回了串行」。
 *
 * 耗时上界不再写死毫秒：CI 机器 load 高时，两路并行实测会到 500ms 以上
 * （timer 抖动 + 调度延迟），写死的 380ms 会误报。改成在**同一次测试、同一负载
 * 下**先量一段串行基线（连等两轮 REQUEST_DELAY_MS），再要求并行耗时明显小于
 * 它。负载抖动会同时抬高基线和实测，比例关系不变，所以不会误报；真退回串行时，
 * 并行耗时≈串行基线，断言依旧会挂。
 */
const REQUEST_DELAY_MS = 200
const PARALLEL_BUDGET_RATIO = 0.95

/** 同一负载下的串行基线：连着等两轮，就是「串行发两路」的实测下界。 */
async function serialTwoRoundBaseline() {
  const started = Date.now()
  await sleep(REQUEST_DELAY_MS)
  await sleep(REQUEST_DELAY_MS)
  return Date.now() - started
}

/** 造一个带并发计数的假 fetcher：每路请求都先等 delay 再回包 */
function countingFetcher(routes, delay) {
  let active = 0
  let maxActive = 0
  let allActiveMs = 0
  const calls = []
  const fetcher = async (url) => {
    const href = String(url)
    calls.push(href)
    active++
    maxActive = Math.max(maxActive, active)
    const startedAt = Date.now()
    try {
      await sleep(delay)
      for (const [match, body] of routes) {
        if (href.includes(match)) return body()
      }
      throw new Error(`未预期的请求：${href}`)
    } finally {
      active--
      allActiveMs += Date.now() - startedAt
    }
  }
  return {
    fetcher,
    calls,
    maxActive: () => maxActive,
    allActiveMs: () => allActiveMs,
    // 让同一 counter 复用两次测量（如 initialize 之后单独量 models）时不带上一次的峰值
    resetMax: () => { maxActive = active },
  }
}

const cookies = [{ name: 'sessionid', value: 'x', domain: 'doubao.com', path: '/', expires: 0, secure: true }]
const importer = async () => ({ profile: 'pasted', cookies, clientInfo: {}, clientVersion: '' })

function officeMenu(models) {
  return {
    modeSelectData: {
      menuConfV2: {
        mode_list: {
          item_list: [
            { mode_id: '1', agent_mode: 2, default_conversation_mode: 'chat', model_list: { item_list: [] } },
            {
              mode_id: '3', agent_mode: 1, default_conversation_mode: 'office',
              model_list: {
                item_list: models.map((m) => ({
                  item_id: 10001,
                  model_item_key: m.key,
                  name: m.name,
                  agent_mode: 1,
                  conversation_mode_list: ['office', 'creation'],
                  model_extra_params: { total_window_size: '300000', memory_profile: '300k_230' },
                  reasoning_effort_config: { default_level: 5, option_list: [3, 5].map((level) => ({ level, name: String(level) })) },
                })),
              },
            },
          ],
        },
      },
    },
  }
}

test('(1) initialize 并行发身份与 launch：两路请求重叠，总耗时约一轮', async () => {
  const { DesktopSession } = await import('../lib/session.mjs')
  const counter = countingFetcher([
    ['/passport/account/info/v2/', () => Response.json({ code: 0, data: { user_id_str: '123456', screen_name: 'Tester' } })],
    ['/alice/user/launch', () => Response.json({ code: 0, data: { assistant_bot_id: '777', country: 'CN', config: { web_id: '123456789', ttwid: 'ttwid-1' } } })],
  ], REQUEST_DELAY_MS)
  const session = new DesktopSession({ uid: '123456', bot: '777' }, { fetcher: counter.fetcher, importer })
  const baseline = await serialTwoRoundBaseline()
  const started = Date.now()
  await session.initialize()
  const elapsed = Date.now() - started
  // 「确实并行」的主判据是下一行：两路请求同一时刻在途。耗时只兜「退回串行」：
  // 并行明显小于「连等两轮」的串行基线，真串行时会≈基线而挂掉。
  assert.equal(counter.maxActive(), 2, '两路请求应同时在途')
  assert.ok(elapsed < baseline * PARALLEL_BUDGET_RATIO, `并行应明显小于串行基线 ${baseline}ms（×${PARALLEL_BUDGET_RATIO}），实际 ${elapsed}ms`)
  assert.equal(session.uid, '123456')
  assert.equal(session.bot, '777')
  assert.equal(session.name, 'Tester')
  assert.equal(session.clientInfo.webId, '123456789')
})

test('(2) models 并行发 brief_list 与 /chat：两路重叠，且目录缓存 300 秒', async () => {
  const { DesktopSession } = await import('../lib/session.mjs')
  const counter = countingFetcher([
    ['/passport/account/info/v2/', () => Response.json({ code: 0, data: { user_id_str: '123456', screen_name: 'Tester' } })],
    ['/alice/user/launch', () => Response.json({ code: 0, data: { assistant_bot_id: '777', country: 'CN', config: { web_id: '123456789', ttwid: 'ttwid-1' } } })],
    ['/alice/slot/action_bar_v3/brief_list', () => Response.json({
      code: 0,
      data: officeMenu([{ key: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash' }]),
    })],
    ['/chat', () => new Response(
      `<html><script>window.__SSR__ = ${JSON.stringify(officeMenu([{ key: 'person-qwen4-max', name: 'Qwen 4 Max' }]))};</script></html>`,
      { headers: { 'content-type': 'text/html' } },
    )],
  ], REQUEST_DELAY_MS)
  const session = new DesktopSession({ uid: '123456', bot: '777' }, { fetcher: counter.fetcher, importer })
  await session.initialize()
  counter.resetMax() // initialize 的两路也会计入峰值，量 models 前清掉
  const callsBefore = counter.calls.length
  const baseline = await serialTwoRoundBaseline()
  const started = Date.now()
  const catalog = await session.models(undefined, true)
  const elapsed = Date.now() - started
  // 与上一项同理：maxActive 证明两路同时在途，耗时只兜串行回退（同一负载下的串行基线）。
  assert.equal(counter.maxActive(), 2, '两路请求应同时在途')
  assert.ok(elapsed < baseline * PARALLEL_BUDGET_RATIO, `并行应明显小于串行基线 ${baseline}ms（×${PARALLEL_BUDGET_RATIO}），实际 ${elapsed}ms`)
  // 两份来源并集：brief 给 DeepSeek，SSR 给 Qwen，基线也在并集里
  assert.ok(catalog.has('deepseek-v4-1-flash'), 'brief_list 的模型应在目录里')
  assert.ok(catalog.has('qwen4-max'), 'SSR 的模型应在目录里')
  assert.ok(catalog.has('auto'), '基线模型应在目录里')
  // 缓存：120 秒内不再发请求（TTL 已从 60s 放到 300s）
  const callsAfterFirst = counter.calls.length
  session.catalogAt = Date.now() - 120_000
  const again = await session.models()
  assert.equal(again, catalog, '缓存期内应直接返回同一份目录')
  assert.equal(counter.calls.length, callsAfterFirst, '缓存期内不应再发请求')
  assert.ok(callsAfterFirst > callsBefore, '首次 models 应发过请求')
})

test('(3) lease.begin 不等后台补扫：旧记录清理再慢，begin 也立即返回', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lease-perf-test-'))
  process.env.DOUBAO_WORK_CACHE = dir
  const { ConversationLease } = await import('../lib/lease.mjs')
  try {
    // 造一条过期旧记录：10 分钟前、进程已死、无 taskMode、无 cleanupAfter，
    // 补扫时必须走 findOwned（翻历史列表）才会删它。
    const session = {
      uid: 'u1',
      profile: 'p',
      bot: '999',
      async request(path) {
        if (path.includes('recent_conv')) {
          await sleep(600) // 模拟线上翻历史列表的慢清理
          return Response.json({
            status_code: 0,
            downlink_body: { pull_recent_conv_chain_downlink_body: { user_id: 'u1', cells: [], has_more: false } },
          })
        }
        return Response.json({ status_code: 0, downlink_body: {} })
      },
    }
    // 先建一条 lease 拿到它落盘的目录结构，再往里面放过期旧记录
    const probe = new ConversationLease(session, { client_meta: { local_conversation_id: `local_${'a'.repeat(32)}` } })
    await probe.begin()
    await probe.finish()
    const staleId = `local_${'b'.repeat(32)}`
    await writeFile(join(probe.dir, `${staleId}.json`), JSON.stringify({
      localId: staleId, bot: '999', startedAt: Date.now() - 600_000, pid: 999999,
    }), { mode: 0o600 })

    const lease = new ConversationLease(session, { client_meta: { local_conversation_id: `local_${'c'.repeat(32)}` } })
    const started = Date.now()
    await lease.begin()
    const elapsed = Date.now() - started
    assert.ok(elapsed < 400, `begin 应立即返回，实际 ${elapsed}ms（清理要 600ms）`)
    assert.ok((await readdir(lease.dir)).includes(`local_${'c'.repeat(32)}.json`), '自己的清理记录应已落盘')
    // 后台补扫最终仍会把旧记录清掉（最多等 2s）
    const deadline = Date.now() + 2000
    for (;;) {
      const files = await readdir(lease.dir)
      if (!files.includes(`${staleId}.json`)) break
      assert.ok(Date.now() < deadline, '后台补扫应在 2s 内清掉旧记录')
      await sleep(50)
    }
    await lease.finish()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('(4) 分片上传 3 路并发：总耗时小于串行，且 finish 的 part 顺序不变', async () => {
  const { uploadFile, _internal } = await import('../lib/image.mjs')
  const big = Buffer.alloc(2 * _internal.PART_SIZE + 64, 0x41)
  const transferCalls = []
  let activeTransfers = 0
  let maxActiveTransfers = 0
  const fakeSession = {
    binding: { uid: '999' },
    json: async () => ({
      upload_auth_token: { access_key: 'AK', secret_key: 'SK', session_token: 'ST' },
      upload_host: 'imagex.example.com',
      service_id: 'ik7evvg4ik',
    }),
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    if (u.includes('Action=ApplyImageUpload')) {
      return Response.json({
        Result: {
          UploadAddress: {
            StoreInfos: [{ StoreUri: 'tos-cn-i-ik7evvg4ik/big.pdf', Auth: 'AUTH-BIG' }],
            UploadHosts: ['tos-hl-x.snssdk.com'],
            SessionKey: 'SESS-BIG',
          },
        },
      })
    }
    if (u.includes('tos-hl-x.snssdk.com')) {
      if (u.includes('phase=init')) return Response.json({ code: 2000, data: { uploadid: 'up-123' } })
      if (u.includes('phase=transfer')) {
        transferCalls.push({ url: u, started: Date.now() })
        // 每片 500ms：串行要 1500ms，3 路并发约 500ms（crc32 是纯 CPU 计算，
        // 每片约 150ms，会拉长总耗时，所以阈值按「并发 < 串行」取，不按 500ms 取）。
        activeTransfers++
        maxActiveTransfers = Math.max(maxActiveTransfers, activeTransfers)
        try { await sleep(500) } finally { activeTransfers-- }
        return Response.json({ code: 2000, message: 'Success' })
      }
      if (u.includes('phase=finish')) {
        const expected = [1, 2, 3].map((p) => {
          const off = (p - 1) * _internal.PART_SIZE
          return `${p}:${_internal.crc32(big.subarray(off, Math.min(off + _internal.PART_SIZE, big.length)))}`
        }).join(',')
        assert.equal(init.body, expected, 'finish 的 partCrcs 必须按 part_number 顺序')
        return Response.json({ code: 2000, message: 'Success' })
      }
    }
    return Response.json({ Result: { Results: [{ Uri: 'tos-cn-i-ik7evvg4ik/big.pdf' }] } })
  }
  try {
    // 同一负载下的串行基线：3 片依次「传输 500ms + 算一次 crc32」，就是退回串行
    // 时这段上传的真实下界。CI 机器 load 高时它会一起变慢，所以按比例比不会误报。
    const baselineStarted = Date.now()
    for (let p = 1; p <= 3; p++) {
      await sleep(500)
      const off = (p - 1) * _internal.PART_SIZE
      _internal.crc32(big.subarray(off, Math.min(off + _internal.PART_SIZE, big.length)))
    }
    const serialBaseline = Date.now() - baselineStarted

    const started = Date.now()
    const att = await uploadFile(fakeSession, { data: big, name: 'big.pdf' })
    const elapsed = Date.now() - started
    assert.equal(att.type, 3)
    assert.equal(att.file.size, big.length)
    assert.equal(transferCalls.length, 3, '应发 3 个分片')
    assert.deepEqual(
      transferCalls.map((c) => Number(new URL(c.url).searchParams.get('part_number'))).sort(),
      [1, 2, 3],
    )
    // 并发与否由上一行 maxActiveTransfers === 3 直接证明（不靠秒表）；耗时只兜
    // 「退回串行」：明显小于同一负载下测出的串行基线，真串行时会≈基线而挂掉。
    assert.ok(elapsed < serialBaseline * PARALLEL_BUDGET_RATIO, `3 路并发应明显小于串行基线 ${serialBaseline}ms（×${PARALLEL_BUDGET_RATIO}），实际 ${elapsed}ms`)
    assert.equal(maxActiveTransfers, 3, '3 个分片应同时在途')
  } finally {
    globalThis.fetch = originalFetch
  }
})
