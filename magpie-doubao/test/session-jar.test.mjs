/**
 * 会话里的极简 cookie jar（lib/session.mjs 的 Jar / splitSetCookie）。
 *
 * 这两块此前零覆盖，而它们直接决定「发出去的上游请求带的是哪个账号的 Cookie」：
 * absorb 解析 Set-Cookie 的 Max-Age / Expires / Domain / Path，
 * headerFor 按域名后缀与过期时间过滤，splitSetCookie 把逗号拼接的头拆回多条。
 *
 * 纯单元测试，不联网：URL 只用来取 hostname。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { _internal } from '../lib/session.mjs'

const { Jar, splitSetCookie } = _internal

const byName = (jar) => Object.fromEntries([...jar.cookies.values()].map((c) => [c.name, c]))

test('absorb：解析 Domain / Path / Secure（HttpOnly 不记，只影响浏览器）', () => {
  const jar = new Jar()
  jar.absorb('https://www.doubao.com/chat/', [
    'a=1; Path=/; Domain=.doubao.com; Secure; HttpOnly',
    'b=2',
  ])
  const { a, b } = byName(jar)
  assert.equal(a.value, '1')
  assert.equal(a.domain, 'doubao.com', 'Domain 前缀的点要剥掉')
  assert.equal(a.path, '/')
  assert.equal(a.secure, true)
  // absorb 只认 Secure；HttpOnly 对「由我们主动拼 Cookie 头发请求」这件事没有意义，
  // 所以 cookie 对象上没有这个字段（Jar.from 从保管库读数时同理）。
  assert.equal(a.httpOnly, undefined)
  assert.equal(b.domain, 'www.doubao.com', '没写 Domain 就落在请求的主机名上')
  assert.equal(b.path, '/', '没写 Path 默认 /')
  assert.equal(b.secure, true, '新建的 cookie 一律标成 secure（豆包只用 https）')
})

test('absorb：Max-Age 换算成绝对过期时间（相对现在）', () => {
  const jar = new Jar()
  const now = Math.floor(Date.now() / 1000)
  jar.absorb('https://www.doubao.com/', ['a=1; Max-Age=3600; Path=/'])
  const { a } = byName(jar)
  assert.ok(a.expires >= now + 3500 && a.expires <= now + 3700, `Max-Age 应换算成未来一小时，实际 ${a.expires}`)
})

test('absorb：Expires 解析成秒级时间戳，坏日期就当会话 cookie', () => {
  const jar = new Jar()
  jar.absorb('https://www.doubao.com/', [
    'a=1; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/',
    'b=2; Expires=not-a-date; Path=/',
  ])
  const { a, b } = byName(jar)
  assert.equal(a.expires, Math.floor(Date.parse('Wed, 21 Oct 2037 07:28:00 GMT') / 1000))
  assert.equal(b.expires, 0, '解析不了的日期按会话 cookie（不过期）处理')
})

test('absorb：值里带等号不被截断，没有名字或没有等号的条目被忽略', () => {
  const jar = new Jar()
  jar.absorb('https://www.doubao.com/', [
    'token=aa=bb==; Path=/',
    '=onlyvalue; Path=/',
    'novalue; Path=/',
  ])
  const cookies = [...jar.cookies.values()]
  assert.equal(cookies.length, 1)
  assert.equal(cookies[0].name, 'token')
  assert.equal(cookies[0].value, 'aa=bb==')
})

test('absorb：同域名同路径同名后到的覆盖先到的', () => {
  const jar = new Jar()
  jar.absorb('https://www.doubao.com/', ['a=old; Path=/', 'a=new; Path=/'])
  assert.equal(byName(jar).a.value, 'new')
  assert.equal(jar.cookies.size, 1, '同名 cookie 不该堆两条')
})

test('absorb：不同 Path 的同名 cookie 分开存（headerFor 不按 Path 过滤，两条都会带出）', () => {
  const jar = new Jar()
  jar.absorb('https://www.doubao.com/', ['a=root; Path=/', 'a=sub; Path=/api'])
  // 这是有意的简化：豆包的 cookie 全在 Path=/ 上，jar 只按域名后缀与过期筛选。
  // 记下「同名不同 Path 会同时出现在头里」这个现状，免得以后误以为做了优先匹配。
  assert.equal(jar.cookies.size, 2, '存储键带 Path，所以两条都在')
  assert.equal(jar.headerFor('https://www.doubao.com/api/x'), 'a=root; a=sub')
  assert.equal(jar.headerFor('https://www.doubao.com/other'), 'a=root; a=sub')
})

test('headerFor：按域名后缀匹配，父域 cookie 带到子域、不带到无关域', () => {
  const jar = new Jar()
  jar.absorb('https://www.doubao.com/', ['parent=1; Domain=doubao.com; Path=/'])
  assert.equal(jar.headerFor('https://www.doubao.com/x'), 'parent=1')
  assert.equal(jar.headerFor('https://doubao.com/x'), 'parent=1')
  assert.equal(jar.headerFor('https://a.b.doubao.com/x'), 'parent=1', '后缀匹配要跨多级')
  assert.equal(jar.headerFor('https://example.com/x'), '', '别的域不该带上')
  assert.equal(jar.headerFor('https://notdoubao.com/x'), '', '不能只按字符串包含判')
})

test('headerFor：过期的过滤掉、没过期与不过期的照常带', () => {
  const jar = new Jar()
  jar.absorb('https://www.doubao.com/', [
    'expired=1; Max-Age=-10; Path=/',
    'alive=2; Max-Age=3600; Path=/',
    'session=3; Path=/',
  ])
  const header = jar.headerFor('https://www.doubao.com/x')
  assert.ok(!header.includes('expired=1'), '过期的不能带')
  assert.ok(header.includes('alive=2'))
  assert.ok(header.includes('session=3'))
})

test('Jar.from：从 cookie 数组建 jar，并按 headerFor 拼出请求头', () => {
  const jar = Jar.from([
    { name: 'sessionid', value: 's1', domain: '.doubao.com', path: '/' },
    { name: 'ttwid', value: 't1', domain: 'www.doubao.com', path: '/' },
    { name: 'other', value: 'o1', domain: 'example.com', path: '/' },
  ])
  assert.equal(jar.headerFor('https://www.doubao.com/chat'), 'sessionid=s1; ttwid=t1')
  assert.equal(jar.headerFor('https://example.com/'), 'other=o1')
})

test('splitSetCookie：数组原样返回，空值返回空数组', () => {
  const list = ['a=1', 'b=2']
  assert.equal(splitSetCookie(list), list)
  assert.deepEqual(splitSetCookie(undefined), [])
  assert.deepEqual(splitSetCookie(''), [])
})

test('splitSetCookie：逗号拼接的多条按「名字=」边界拆开，不切断 Expires 里的逗号', () => {
  const raw = 'a=1; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/, b=2; Path=/; HttpOnly'
  assert.deepEqual(splitSetCookie(raw), [
    'a=1; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/',
    'b=2; Path=/; HttpOnly',
  ])
})

test('splitSetCookie：单条带逗号日期的不会被拆成两条', () => {
  const raw = 'a=1; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/'
  assert.deepEqual(splitSetCookie(raw), [raw])
})

test('splitSetCookie：值里带逗号、条目间有多余空白，都按「名字=」边界正确处理', () => {
  // 值里的逗号（a=x,y）不能被当成条目边界
  assert.deepEqual(splitSetCookie('a=x,y; Path=/, b=2; Path=/'), ['a=x,y; Path=/', 'b=2; Path=/'])
  // 条目之间的空白与多余分号不影响切分
  assert.deepEqual(splitSetCookie('a=1; Path=/; , b=2; Path=/'), ['a=1; Path=/;', 'b=2; Path=/'])
  assert.deepEqual(splitSetCookie(', a=1; Path=/'), ['a=1; Path=/'])
})

test('splitSetCookie：没有属性段的 `a=1, b=2` 现状是不拆（正则要求第二段带分号）', () => {
  // 记下这个已知边界：node 真正合并多条时每条都带 Path=/ 之类的属性，
  // 所以生产路径上不会走到「无属性、纯逗号」这一支。以后换实现别以为漏测了。
  assert.deepEqual(splitSetCookie('a=1, b=2'), ['a=1, b=2'])
})

test('splitSetCookie 的结果能被 jar.absorb 直接吸收（两条都进 jar）', () => {
  const jar = new Jar()
  jar.absorb('https://www.doubao.com/', splitSetCookie('a=1; Path=/, b=2; Path=/'))
  assert.equal(jar.cookies.size, 2)
  assert.equal(jar.headerFor('https://www.doubao.com/'), 'a=1; b=2')
})