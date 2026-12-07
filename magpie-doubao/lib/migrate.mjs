/**
 * 目录改名后的迁就与迁移。
 *
 * 早先的版本把保管库与缓存放在 `magpie-doubao-work-auth`（沿用了上游包的名字）。
 * 现在插件自己的目录叫 `magpie-doubao`。老用户的登录态、vault.key、会话记录
 * 都在老目录里，不能让它们因为改名丢一次。
 *
 * 规则：
 *  - 只用默认路径时才迁移；设了 DOUBAO_WORK_VAULT / DOUBAO_WORK_CACHE 就完全不管。
 *  - 新目录已存在 → 什么都不做（也不覆盖）。
 *  - 老目录不存在或读不了 → 静默跳过，绝不让登录因此失败。
 *
 * 绝不能删、改名、改写老目录：上游包可能还开着它。复制，然后收工。
 * 幂等靠「先复制到同级临时名再 rename」：目标已存在时 rename 失败就当成功，
 * 多个进程同时迁也只有一个能改名成功，其余看到目标已在、直接返回。
 */
import { chmod, cp, mkdir, rename, stat, rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

export const LEGACY_DIR_NAME = 'magpie-doubao-work-auth'
export const DIR_NAME = 'magpie-doubao'

/**
 * 老目录与新目录在同一个父目录下且名字恰好是旧/新时，作一次迁就复制。
 *
 * @param {string} dir 本次要用的默认目录
 * @param {string} legacyName 旧目录名
 */
export async function adoptLegacyRoot(dir, legacyName = LEGACY_DIR_NAME) {
  if (basename(dir) !== DIR_NAME) return
  const legacy = join(dirname(dir), legacyName)
  const temp = join(dirname(dir), `.${DIR_NAME}.adopt-${process.pid}-${randomBytes(4).toString('hex')}`)
  try {
    if (!(await isDirectory(legacy))) return
    if (await exists(dir)) return

    await mkdir(temp, { recursive: true, mode: 0o700 })
    // dereference: false —— 老目录里万一是链接，按链接本身复制，不去跟出去
    await cp(legacy, temp, { recursive: true, force: true, dereference: false, preserveTimestamps: true })
    await tighten(temp)
    try {
      await rename(temp, dir)
    } catch (error) {
      // 别的进程先改名成功了：目标已存在就是成功，其余情况放弃（老目录原样留着）
      if (error?.code !== 'EEXIST' && !(await exists(dir))) throw error
    }
  } catch {
    // 迁就走不通不该挡登录：老目录读不了、磁盘满、权限不对，一律静默
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => {})
  }
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** 目录 0700，vault.key 0600。复制出来的权限不一定对，这里按约定收紧一次。 */
async function tighten(root) {
  await chmod(root, 0o700).catch(() => {})
  const key = join(dirname(root), 'vault.key')
  if (await exists(key)) await chmod(key, 0o600).catch(() => {})
  const { readdir } = await import('node:fs/promises')
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) await tighten(path).catch(() => {})
    else if (entry.name === 'vault.key') await chmod(path, 0o600).catch(() => {})
  }
}