/**
 * GET /v1/models 的模型目录。
 *
 * 目录本身由插件的账号会话提供：DesktopSession.models() 在会话上缓存 300 秒
 * （this.catalog / this.catalogAt，见 lib/session.mjs），所以这里每次调用都是
 * 一次缓存读，只有过期或被强制刷新时才真的打上游。
 *
 * 网关不再自己建第二个 DesktopSession：那样两份目录各缓存各的，普通对话刚
 * 拉过的目录 /v1/models 还得再打一次上游。
 *
 * 这里只做两件事：把会话里的 Map 翻成 OpenAI 的模型列表形状，以及在刷新
 * 失败时退回上一次成功的结果——模型目录不是关键路径，不值得为它让客户端
 * 连列表都拿不到。第一次就失败（没有旧结果可退）照旧把错误抛给调用方。
 */
export function createCatalog(load) {
  if (typeof load !== 'function') throw new TypeError('catalog requires a loader function')

  let last

  return async function catalog() {
    let entries
    try {
      entries = await load()
    } catch (error) {
      if (last) return last
      throw error
    }
    last = {
      object: 'list',
      data: [...entries].map(([id, model]) => ({
        id: `doubao-${id}`,
        object: 'model',
        created: 0,
        owned_by: 'doubao',
        name: model.name,
        rate: model.rate ?? model.rateText ?? null,
        context: model.context ?? null,
      })),
    }
    return last
  }
}