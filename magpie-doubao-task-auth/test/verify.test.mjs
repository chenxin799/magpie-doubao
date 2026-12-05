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

test('用户关掉窗口后，冷却期内不再自动重开', async () => {
  const uid = 'test-user-closed'
  const session = { binding: { uid }, jar: { cookies: new Map() } }
  // 手动标记成"用户关过"
  _internal.userClosed.set(uid, Date.now())
  try {
    const r = await openVerifyWindow(session)
    assert.equal(r.opened, false, '用户关过就不该自动再开')
    assert.match(r.reason, /用户关掉/)
  } finally {
    _internal.userClosed.delete(uid)
  }
})
