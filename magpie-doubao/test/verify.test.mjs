import { test } from 'node:test'
import assert from 'node:assert/strict'
import { autoWindowEnabled, verifyHint, openVerifyWindow, _internal } from '../lib/verify.mjs'

const fakeSession = { binding: { uid: '123456' }, jar: { cookies: new Map() } }

test('默认不自动开窗（issue #24）', () => {
  const before = process.env.DOUBAO_VERIFY_WINDOW
  delete process.env.DOUBAO_VERIFY_WINDOW
  try {
    assert.equal(autoWindowEnabled(), false, '不设变量时必须关着')
    // 提示里只给网址，不说"已为你打开"
    const hint = verifyHint(fakeSession)
    assert.match(hint, /doubao\.com\/chat/)
    assert.doesNotMatch(hint, /已尝试为你打开/, '默认不该说已经开了窗口')
  } finally {
    if (before !== undefined) process.env.DOUBAO_VERIFY_WINDOW = before
  }
})

test('显式开启后才自动开窗', () => {
  const before = process.env.DOUBAO_VERIFY_WINDOW
  try {
    for (const v of ['auto', '1', 'true', 'TRUE', 'Auto']) {
      process.env.DOUBAO_VERIFY_WINDOW = v
      assert.equal(autoWindowEnabled(), true, `${v} 应被视为开启`)
    }
    for (const v of ['off', '0', 'false', '', 'no']) {
      process.env.DOUBAO_VERIFY_WINDOW = v
      assert.equal(autoWindowEnabled(), false, `${v} 不该被视为开启`)
    }
    process.env.DOUBAO_VERIFY_WINDOW = 'auto'
    assert.match(verifyHint(fakeSession), /已尝试为你打开/)
  } finally {
    if (before === undefined) delete process.env.DOUBAO_VERIFY_WINDOW
    else process.env.DOUBAO_VERIFY_WINDOW = before
  }
})

test('没有 uid 时不开窗', async () => {
  const r = await openVerifyWindow({ binding: {} })
  assert.equal(r.opened, false)
  assert.match(r.reason, /uid/)
})

test('同一账号 60 秒内不重复尝试开窗，避免重试把窗口弹爆', async () => {
  const uid = 'test-attempt-cooldown'
  const session = { binding: { uid }, jar: { cookies: new Map() } }
  try {
    // 第一次尝试因没有 Cookie 失败，但 lastAttempt 已经记下了
    const first = await openVerifyWindow(session)
    assert.equal(first.opened, false)
    assert.match(first.reason, /Cookie/)
    const second = await openVerifyWindow(session)
    assert.equal(second.opened, false)
    assert.match(second.reason, /刚刚已经尝试过了/)
  } finally {
    _internal.openWindows.delete(uid)
  }
})
