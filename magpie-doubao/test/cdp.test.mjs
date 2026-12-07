import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findDebugPorts, cookiesFromDebugPort, browserCandidates } from '../lib/cdp.mjs'

test('没有调试端口时返回空数组', async () => {
  const ports = await findDebugPorts([59991, 59992, 59993])
  assert.deepEqual(ports, [])
})

test('不给端口就不扫描：没有默认端口列表', async () => {
  await assert.rejects(() => findDebugPorts(), /显式指定调试端口/)
  await assert.rejects(() => findDebugPorts([]), /显式指定调试端口/)
})

test('cookiesFromDebugPort 不给端口就抛错（不去连不是自己启动的浏览器）', async () => {
  await assert.rejects(() => cookiesFromDebugPort('doubao.com'), /显式指定调试端口/)
  await assert.rejects(() => cookiesFromDebugPort('doubao.com', undefined), /显式指定调试端口/)
  await assert.rejects(() => cookiesFromDebugPort('doubao.com', '9222'), /显式指定调试端口/)
})

test('找不到端口时 cookiesFromDebugPort 报错并提示替代方式', async () => {
  try {
    await cookiesFromDebugPort('doubao.com', 59995)
    assert.fail('不该成功')
  } catch (error) {
    assert.match(String(error.message), /调试端口|登录/)
  }
})

test('浏览器候选列表里每个条目都有 name 和 path', () => {
  const list = browserCandidates()
  assert.ok(list.length > 0)
  for (const item of list) {
    assert.equal(typeof item.name, 'string')
    assert.equal(typeof item.path, 'string')
    assert.ok(item.path.length > 0)
  }
})

test('cookiesFromDebugPort 只探测给定的那一个端口，不扫默认端口段', async () => {
  // 用桩数请求次数来证明「只试那一个」，不再拿墙钟当上限：
  // CI 负载高时 5 秒的墙钟断言会误报，而请求次数与机器忙闲无关。
  const probes = []
  const original = globalThis.fetch
  globalThis.fetch = async (url) => {
    probes.push(String(url))
    // 端口上没开服务：让守卫走「找不到端口」那条分支
    return new Response('', { status: 502 })
  }
  try {
    await assert.rejects(cookiesFromDebugPort('doubao.com', 59996), /调试端口/)
    assert.equal(probes.length, 1, `只该探测一个端口，实际 ${probes.length} 次：${probes.join(', ')}`)
    assert.match(probes[0], /127\.0\.0\.1:59996\/json\/version$/)
  } finally {
    globalThis.fetch = original
  }
})
