/**
 * AC4：默认目录从 magpie-doubao-work-auth 改名到 magpie-doubao，并做一次性迁移。
 *
 * 迁移必须「复制」而不是搬走：老目录原样留着（上游包可能还在用）。
 * 这里全部用临时 HOME / XDG 目录，绝不碰真实的 ~/.config / ~/.cache。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, stat, writeFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { adoptLegacyRoot, LEGACY_DIR_NAME, DIR_NAME } from '../lib/migrate.mjs'

async function tempHome() {
  return mkdtemp(join(tmpdir(), 'magpie-doubao-migrate-'))
}

async function mode(path) {
  return (await stat(path)).mode & 0o777
}

async function seedLegacy(home) {
  const legacy = join(home, LEGACY_DIR_NAME)
  await mkdir(join(legacy, 'vault'), { recursive: true, mode: 0o700 })
  await writeFile(join(legacy, 'vault.key'), Buffer.alloc(32, 7), { mode: 0o600 })
  await writeFile(join(legacy, 'vault', '130221591781834.bin'), 'sealed-cookie-blob', { mode: 0o600 })
  await mkdir(join(legacy, 'contexts', 'abc'), { recursive: true })
  await writeFile(join(legacy, 'contexts', 'abc', 'k.json'), '{"conversationId":"c1"}')
  return legacy
}

test('旧目录存在、新目录不存在：整棵复制过来，内容一致、模式正确，旧目录原样还在', async () => {
  const home = await tempHome()
  try {
    const legacy = await seedLegacy(home)
    const target = join(home, DIR_NAME)
    await adoptLegacyRoot(target)

    assert.ok(existsSync(target), '应建出新的默认目录')
    assert.equal(await readFile(join(target, 'vault', '130221591781834.bin'), 'utf8'), 'sealed-cookie-blob')
    assert.equal(await readFile(join(target, 'contexts', 'abc', 'k.json'), 'utf8'), '{"conversationId":"c1"}')
    assert.equal((await readFile(join(target, 'vault.key'))).length, 32)
    assert.equal(await mode(target), 0o700, '目录 0700')
    assert.equal(await mode(join(target, 'vault.key')), 0o600, 'vault.key 0600')

    // 旧目录原样保留（内容、名字都没动）
    assert.deepEqual((await readdir(legacy)).sort(), ['contexts', 'vault', 'vault.key'])
    assert.equal(await readFile(join(legacy, 'vault', '130221591781834.bin'), 'utf8'), 'sealed-cookie-blob')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('再跑一次不变：新目录已有的内容不被覆盖，也不留临时目录', async () => {
  const home = await tempHome()
  try {
    await seedLegacy(home)
    const target = join(home, DIR_NAME)
    await adoptLegacyRoot(target)
    await writeFile(join(target, 'vault', '130221591781834.bin'), 'newer-record')

    await adoptLegacyRoot(target)
    assert.equal(await readFile(join(target, 'vault', '130221591781834.bin'), 'utf8'), 'newer-record', '不该被旧内容覆盖')

    const leftovers = (await readdir(home)).filter((name) => name.startsWith(`.${DIR_NAME}.adopt-`))
    assert.deepEqual(leftovers, [], '不该留下临时目录')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('新目录已存在：不动它（也不看老目录里的东西）', async () => {
  const home = await tempHome()
  try {
    await seedLegacy(home)
    const target = join(home, DIR_NAME)
    await mkdir(target, { recursive: true, mode: 0o700 })
    await writeFile(join(target, 'marker'), 'keep me')

    await adoptLegacyRoot(target)
    assert.deepEqual((await readdir(target)).sort(), ['marker'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('设了环境变量（自定义目录）时不发生迁移；旧目录不存在时也安静跳过', async () => {
  const home = await tempHome()
  try {
    await seedLegacy(home)
    // 自定义目录名不是 magpie-doubao（DOUBAO_WORK_VAULT / CACHE 的典型用法）
    const custom = join(home, 'somewhere-else')
    await adoptLegacyRoot(custom)
    assert.equal(existsSync(custom), false)

    // 旧目录不存在的默认路径：不建新目录、不抛错
    const bare = await tempHome()
    try {
      await adoptLegacyRoot(join(bare, DIR_NAME))
      assert.equal(existsSync(join(bare, DIR_NAME)), false)
    } finally {
      await rm(bare, { recursive: true, force: true })
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('vaultRoot 默认路径改名，且登录读档时会触发迁移', async () => {
  const home = await tempHome()
  const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
  try {
    await seedLegacy(home)
    process.env.XDG_CONFIG_HOME = home
    // vault.mjs 在模块加载时按平台算路径，这里重新加载一次拿到当前环境
    const { vaultRoot, listAccounts } = await import('../lib/vault.mjs?case=migrate')
    assert.equal(vaultRoot(), join(home, DIR_NAME, 'vault'))

    // loadAccount 会先 ensureVaultDir：老账号应能在新目录里读到（这里只验证列出不报错）
    const accounts = await listAccounts()
    assert.ok(Array.isArray(accounts))
    assert.ok(existsSync(join(home, DIR_NAME, 'vault.key')), '迁移应把 vault.key 一起带过去')
  } finally {
    if (saved.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = saved.XDG_CONFIG_HOME
    await rm(home, { recursive: true, force: true })
  }
})