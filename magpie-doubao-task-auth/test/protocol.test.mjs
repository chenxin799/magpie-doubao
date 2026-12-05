import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepareRequest, upstreamBody, decodeReply } from '../lib/protocol.mjs'
import { normalizeQuota } from '../lib/quota.mjs'

test('普通对话：历史与系统指令编进提示词', () => {
  const prepared = prepareRequest({
    model: 'auto',
    messages: [
      { role: 'system', content: '你是一个严谨的助手。' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好，有什么可以帮你？' },
      { role: 'user', content: '继续' },
    ],
  })
  assert.equal(prepared.request.model, 'auto')
  assert.equal(prepared.tools, undefined)
  assert.ok(prepared.prompt.includes('你是一个严谨的助手。'))
  assert.ok(prepared.prompt.includes('"role":"user"'))
})

test('多段 content 数组被拼成文本', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: '前' }, { type: 'text', text: '后' }] }],
  })
  assert.ok(prepared.prompt.includes('前后'))
})

test('带工具时提示词里带上协议与工具定义', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: '读文件' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    tool_choice: 'auto',
  })
  assert.ok(prepared.tools)
  assert.ok(prepared.prompt.includes('工具传输协议'))
  assert.ok(prepared.prompt.includes('read_file'))
})

test('tool_choice=none 时不带工具', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'x' } }],
    tool_choice: 'none',
  })
  assert.equal(prepared.tools, undefined)
})

test('上游请求体带齐桌面端需要的字段', () => {
  const session = { bot: '123456' }
  const prepared = prepareRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })
  const selected = {
    itemId: 11, key: 'deepseek-v4-1-flash', modeId: 'mode_office', agentMode: 7,
    extraParams: { provider_id: 'deepseek' }, level: 5,
  }
  const body = upstreamBody(session, prepared, selected)
  assert.equal(body.client_meta.bot_id, '123456')
  assert.match(body.client_meta.local_conversation_id, /^local_[a-f0-9]{32}$/)
  assert.equal(body.option.model_config.model_item_key, 'deepseek-v4-1-flash')
  assert.equal(body.option.aggregate_params.provider_id, 'deepseek')
  assert.equal(body.option.conversation_init_ext.reasoning_effort, '5')
  assert.equal(body.messages[0].content_block[0].content.text_block.text, prepared.prompt)
})

test('office task flag creates a fresh server-side task request', () => {
  const prepared = prepareRequest({ model: 'm', messages: [{ role: 'user', content: '列出文件' }], doubao_office_task: true })
  assert.equal(prepared.taskMode, true)
  const selected = { itemId: 11, key: 'deepseek-v4-1-flash', modeId: '3', agentMode: 1, extraParams: {}, level: 5 }
  const body = upstreamBody({ bot: '123' }, prepared, selected, [], { conversationId: 'stale', messageIndex: 12 })
  const task = body.option.general_task_param
  assert.equal(body.option.need_create_conversation, true)
  assert.equal(body.client_meta.conversation_id, '')
  assert.equal(body.client_meta.last_message_index, null)
  assert.equal(task.thread_local_message_id[0], body.messages[0].local_message_id)
  assert.deepEqual(task.client_option, { enable_sandbox: false, os: 'Windows', shared_folder_path: [] })
  assert.deepEqual(task.agent_task_param, { runtime_type: 1 })
  assert.equal(body.option.conversation_init_ext.agent_task_param, '{"runtime_type":1}')
  assert.deepEqual(body.option.conversation_init_option, { project_id: '', need_ack_conversation: true })
  assert.deepEqual(body.option.queue_client_state, { queue_enabled: true, queue_is_empty: true, queue_submit_mode: 2 })
  assert.deepEqual(JSON.parse(body.ext.general_task_param), task)
  assert.equal(body.ext.resourcemention, '1')
  assert.deepEqual(JSON.parse(body.ext.conversation_init_option), body.option.conversation_init_option)
})

test('office task flag is supported through extra_body and rejects incompatible output modes', () => {
  const base = { model: 'm', messages: [{ role: 'user', content: '执行' }] }
  assert.equal(prepareRequest({ ...base, extra_body: { doubao_office_task: true } }).taskMode, true)
  assert.throws(
    () => prepareRequest({ ...base, doubao_office_task: true, tools: [{ type: 'function', function: { name: 'x' } }] }),
    (error) => error.code === 'incompatible_task_mode',
  )
  assert.throws(
    () => prepareRequest({ ...base, doubao_office_task: true, response_format: { type: 'json_object' } }),
    (error) => error.code === 'incompatible_task_mode',
  )
})

test('office task sandbox flag and task input passthrough', () => {
  const base = { model: 'm', messages: [{ role: 'user', content: '执行' }] }
  const selected = { itemId: 11, key: 'deepseek-v4-1-flash', modeId: '3', agentMode: 1, extraParams: {}, level: 5 }
  // 默认：沙箱关闭、任务输入为空 project_context（与之前行为一致）
  const def = prepareRequest({ ...base, doubao_office_task: true })
  assert.equal(def.enableSandbox, false)
  assert.equal(def.taskInput, undefined)
  const defTask = upstreamBody({ bot: '123' }, def, selected).option.general_task_param
  assert.equal(defTask.client_option.enable_sandbox, false)
  assert.equal(defTask.task_input_json, '{"project_context":{}}')
  // 开关与输入透传（extra_body 同样支持）
  const prepared = prepareRequest({
    ...base,
    doubao_office_task: true,
    extra_body: { doubao_enable_sandbox: true, doubao_task_input: { project_context: {}, schema_version: 1 } },
  })
  assert.equal(prepared.enableSandbox, true)
  const taskBody = upstreamBody({ bot: '123' }, prepared, selected)
  const task = taskBody.option.general_task_param
  assert.equal(task.client_option.enable_sandbox, true)
  assert.deepEqual(JSON.parse(task.task_input_json), { project_context: {}, schema_version: 1 })
  assert.deepEqual(JSON.parse(taskBody.ext.general_task_param), task)
  // 字符串形式的任务输入也接受；非法值报 400
  const str = prepareRequest({ ...base, doubao_office_task: true, doubao_task_input: '{"project_context":{}}' })
  assert.deepEqual(str.taskInput, { project_context: {} })
  assert.throws(
    () => prepareRequest({ ...base, doubao_enable_sandbox: 'yes' }),
    (error) => error.code === 'invalid_request',
  )
  assert.throws(
    () => prepareRequest({ ...base, doubao_task_input: [1] }),
    (error) => error.code === 'invalid_request',
  )
  assert.throws(
    () => prepareRequest({ ...base, doubao_task_input: '{bad' }),
    (error) => error.code === 'invalid_request',
  )
})

test('解析工具回复', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
  })
  const message = decodeReply('{"content":"","tool_calls":[{"name":"read_file","arguments":{"path":"a"}}]}', prepared)
  assert.equal(message.tool_calls.length, 1)
  assert.equal(message.tool_calls[0].function.name, 'read_file')
  assert.equal(JSON.parse(message.tool_calls[0].function.arguments).path, 'a')
})

test('不需要工具时直接返回正文', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [{ type: 'function', function: { name: 't' } }],
    tool_choice: 'auto',
  })
  const message = decodeReply('就是一段普通回答', prepared)
  assert.equal(message.content, '就是一段普通回答')
  assert.equal(message.tool_calls, undefined)
})

test('工具回复被截断时不作废整轮：能救回的调用照常交出', () => {
  // 模型中途停下，外层 JSON 没闭合（issue #4）。前面完整的调用仍然可用
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [
      { type: 'function', function: { name: 'shell', parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'submit', parameters: { type: 'object' } } },
    ],
    tool_choice: 'auto',
  })
  const message = decodeReply('{"content":"ok","tool_calls":[{"name":"shell","arguments":{"command":"ls"}},{"name":"submit","arguments":{"r":"没写完', prepared)
  assert.equal(message.tool_calls.length, 1)
  assert.equal(message.tool_calls[0].function.name, 'shell')
  assert.equal(message.content, 'ok')
})

test('工具回复截断且救不回调用时，当普通回复返回而不是 502', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [{ type: 'function', function: { name: 'submit', parameters: { type: 'object' } } }],
    tool_choice: 'auto',
  })
  const message = decodeReply('{"content":"我要提交报告","tool_calls":[{"name":"submit","arguments":{"report":"第一段很长…综合判断抓', prepared)
  // 半截 JSON 不要原样丢给客户端，只还内容
  assert.equal(message.content, '我要提交报告')
  assert.equal(message.tool_calls, undefined)
})

test('required 下截断仍报错，因为客户端要的是确定的调用', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [{ type: 'function', function: { name: 'submit', parameters: { type: 'object' } } }],
    tool_choice: 'required',
  })
  assert.throws(
    () => decodeReply('{"content":"","tool_calls":[{"name":"submit","arguments":{"r":"没写完', prepared),
    (error) => error.code === 'invalid_tool_response',
  )
})

test('tool_choice=required 但没返回调用时报错', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [{ type: 'function', function: { name: 't' } }],
    tool_choice: 'required',
  })
  assert.throws(() => decodeReply('普通回答', prepared), /工具调用/)
})

test('返回未声明的工具时报错', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [{ type: 'function', function: { name: 't' } }],
  })
  assert.throws(() => decodeReply('{"content":"","tool_calls":[{"name":"evil","arguments":{}}]}', prepared), /未声明的工具/)
})

test('json_object 校验', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    response_format: { type: 'json_object' },
  })
  assert.deepEqual(decodeReply('{"a":1}', prepared).content, '{"a":1}')
  assert.throws(() => decodeReply('不是json', prepared), /合法 JSON/)
  assert.throws(() => decodeReply('[1,2]', prepared), /JSON 对象/)
})

test('额度：多额度池与到期字段', () => {
  const overview = { current_subscription: { display: { short_name: 'Pro' }, end_time: 1799999999 } }
  const summary = {
    window_limit_section: {
      usage_exhausted: false,
      window_limit_groups: [{
        feature_group_name: '豆包工作',
        window_limits: [{ used_percent: 42, used_amount: 420, total_amount: 1000, end_time: 1800000000 }],
      }],
    },
    incentive_quota_section: {
      usage_exhausted: true,
      window_limit_groups: [{
        feature_group_name: '新人赠送',
        window_limits: [{ used_percent: 100, used_amount: 50, total_amount: 50, end_time: 1801000000 }],
      }],
    },
  }
  const quota = normalizeQuota(overview, summary, '小明')
  assert.equal(quota.plan, 'Pro')
  assert.equal(quota.windows.length, 2)
  const [sub, gift] = quota.windows
  assert.equal(sub.amount, 420)
  assert.equal(sub.limit, 1000)
  assert.equal(sub.unit, '积分')
  assert.ok(sub.resetsAt)
  assert.equal(gift.aside, true, '另一池还有余量时，耗尽的池应标记 aside')
  assert.ok(gift.runsOutAt)
  assert.equal(gift.runsOut, 0)
})

test('额度接口什么都没给时不编造数值', () => {
  const quota = normalizeQuota({}, {}, 'u')
  assert.deepEqual(quota.windows, [])
  assert.equal(quota.plan, '豆包工作')
})

test('30 天赠送订阅要在套餐名上标出来', () => {
  // 以前完全不读 is_membership_gift，有赠送的用户看着像没订阅。
  const overview = {
    is_membership_gift: true,
    current_subscription: { display: { short_name: '免费体验' }, end_time: 1797219471986 },
  }
  assert.equal(normalizeQuota(overview, {}, 'u').plan, '免费体验（赠送）')
  const plain = { is_membership_gift: false, current_subscription: { display: { short_name: '免费体验' } } }
  assert.equal(normalizeQuota(plain, {}, 'u').plan, '免费体验')
})

test('有总量时显示「已用 / 上限」，不被 used_percent 抢走', () => {
  // 赠送套餐恒返回 used_percent: 0 且同时给 total/used，旧代码只看百分比，
  // 界面上只剩「近 7 天 0」，看不到 500 的上限。
  const summary = {
    window_limit_section: {
      window_limit_groups: [{
        feature_group_name: '个人订阅',
        window_limits: [{ total_amount: '500', used_amount: '0', used_percent: 0, end_time: 0 }],
      }],
    },
  }
  const [w] = normalizeQuota({}, summary, 'u').windows
  assert.equal(w.amount, 0)
  assert.equal(w.limit, 500)
  assert.match(w.display, /0 \/ 500/)
})

test('活动赠送卡做成额度窗口', () => {
  // 免费体验账号的额度常常只存在于 marketing/card/list 里，不读就显示「暂无额度」。
  const cards = {
    data: {
      cards: [{
        card_key: 'quota_reset_card',
        source_display_text: '活动赠送',
        expire_time: new Date(Date.now() + 86400_000).toISOString(),
        track_params: { card_balance: 1, valid_days: 30 },
        usable_on_current_device: true,
      }],
    },
  }
  const [w] = normalizeQuota({}, {}, 'u', null, cards).windows
  assert.match(w.name, /活动赠送/)
  assert.equal(w.amount, 1)
  assert.match(w.display, /剩 1 次/)
  assert.ok(w.runsOutAt)
})

test('签到状态做成额度窗口：未签时提示去客户端', () => {
  const quota = normalizeQuota({}, {}, 'u', { found: true, claimed: false, points: 200, streak: 2 })
  const signin = quota.windows.find((w) => w.name.startsWith('每日签到'))
  assert.ok(signin, '额度卡片应含签到窗口')
  assert.match(signin.name, /今日未签/)
  assert.match(signin.name, /可领 200 额度/)
  assert.equal(signin.usedNote, '需去豆包电脑版领')
  assert.equal(signin.streak, 2)
  assert.equal(signin.credit, 200)
})

test('已签到时显示连续天数', () => {
  const quota = normalizeQuota({}, {}, 'u', { found: true, claimed: true, points: 200, streak: 7 })
  const signin = quota.windows.find((w) => w.name.startsWith('每日签到'))
  assert.match(signin.name, /今日已签/)
  assert.match(signin.name, /连续 7 天/)
  assert.equal(signin.usedNote, '已领取')
})

test('没有签到活动时不显示签到窗口', () => {
  assert.deepEqual(normalizeQuota({}, {}, 'u', { found: false }).windows, [])
  assert.deepEqual(normalizeQuota({}, {}, 'u', undefined).windows, [])
})

test('签到字段缺失时窗口仍可用，不出现 undefined', () => {
  const quota = normalizeQuota({}, {}, 'u', { found: true, claimed: false })
  const signin = quota.windows[0]
  assert.equal(signin.name, '每日签到（今日未签）')
  assert.equal(signin.credit, undefined)
  assert.equal(signin.streak, undefined)
})

test('推理档位传数字时归一化成名字，不静默丢弃', () => {
  // 少数客户端按 3/4/5… 传档位，直接丢掉会让用户以为档位设置没生效
  const numeric = prepareRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 3 })
  assert.equal(numeric.request.reasoning_effort, 'low')

  const high = prepareRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 5 })
  assert.equal(high.request.reasoning_effort, 'high')

  // 名字照常透传
  const named = prepareRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'max' })
  assert.equal(named.request.reasoning_effort, 'max')

  // 认不出的值当作没给，交给模型的默认档位
  const unknown = prepareRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 99 })
  assert.equal(unknown.request.reasoning_effort, undefined)
})

test('赠送额度用满但 usage_exhausted 仍为 false 时，也要标 aside（issue #20）', () => {
  // 实测有的账号活动赠送额度已经 1600/1600（已用 100%），
  // 但服务端返回 usage_exhausted: false。只看标志会让 magpie 拿满格的
  // 赠送池当总体进度，界面显示「几乎用尽」，而订阅额度其实还剩八成。
  const summary = {
    window_limit_section: {
      usage_exhausted: false,
      window_limit_groups: [{
        feature_group_name: '订阅额度',
        window_limits: [{ used_amount: 293, total_amount: 2142, used_percent: 13 }],
      }],
    },
    incentive_quota_section: {
      usage_exhausted: false, // 服务端没置 true
      window_limit_groups: [{
        feature_group_name: '活动赠送额度',
        window_limits: [{ used_amount: 1600, total_amount: 1600, used_percent: 100 }],
      }],
    },
  }
  const quota = normalizeQuota({}, summary, 'u')
  const gift = quota.windows.find((w) => w.name.includes('活动赠送'))
  const sub = quota.windows.find((w) => w.name.includes('订阅额度'))
  assert.equal(gift.aside, true, '用满的赠送池应标 aside，不参与总体判断')
  assert.equal(sub.aside, false, '还有余量的订阅池不该标 aside')
})

test('两个池都满时不标 aside（账号确实没额度了）', () => {
  const summary = {
    window_limit_section: {
      usage_exhausted: true,
      window_limit_groups: [{ feature_group_name: '订阅额度', window_limits: [{ used_amount: 100, total_amount: 100, used_percent: 100 }] }],
    },
    incentive_quota_section: {
      usage_exhausted: true,
      window_limit_groups: [{ feature_group_name: '活动赠送额度', window_limits: [{ used_amount: 50, total_amount: 50, used_percent: 100 }] }],
    },
  }
  const quota = normalizeQuota({}, summary, 'u')
  for (const w of quota.windows) assert.equal(w.aside, false, `${w.name} 不该标 aside`)
})

// ---------------------------------------------------------------- 任务模式字段对齐（S5/S6/S9）

const TASK_SELECTED = { itemId: 11, key: 'person-deepseek-v4-1-flash-261017', modeId: '3', agentMode: 1, extraParams: {}, level: 5 }

test('S5：任务模式的 last_message_index 是 null，普通对话保持 0 或上次序号', () => {
  const task = prepareRequest({ model: 'm', messages: [{ role: 'user', content: '任务' }], doubao_office_task: true })
  const taskBody = upstreamBody({ bot: '1' }, task, TASK_SELECTED, [], { conversationId: 'stale', messageIndex: 12 })
  assert.equal(taskBody.client_meta.last_message_index, null, '任务抓包是 null')
  assert.equal(taskBody.client_meta.conversation_id, '')

  const plain = prepareRequest({ model: 'm', messages: [{ role: 'user', content: '你好' }] })
  assert.equal(upstreamBody({ bot: '1' }, plain, TASK_SELECTED).client_meta.last_message_index, 0, '新建普通会话仍是 0')
  assert.equal(upstreamBody({ bot: '1' }, plain, TASK_SELECTED, [], { conversationId: '9', messageIndex: 12 }).client_meta.last_message_index, 12, '复用会话接着上次')
})

test('S6：prompt 里的 skill:// 链接还原成 mention_skill_list，空形状时三项都在', () => {
  const withSkill = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: '[创意设计](skill://doubao-creative-design?type=2&id=344492585218) 做 9 张图' }],
    doubao_office_task: true,
  })
  const agg = upstreamBody({ bot: '1' }, withSkill, TASK_SELECTED).option.aggregate_params
  assert.equal(agg.mention_skill_list, '["doubao-creative-design"]')
  assert.equal(agg.mention_plugin_list, '[]')
  assert.equal(agg.mention_ext, '[]')

  // 没有 skill 链接时发空形状，而不是省掉键（抓包形状如此）
  const plain = prepareRequest({ model: 'm', messages: [{ role: 'user', content: '列出文件' }], doubao_office_task: true })
  const empty = upstreamBody({ bot: '1' }, plain, TASK_SELECTED).option.aggregate_params
  assert.equal(empty.mention_skill_list, '[]')
  assert.equal(empty.mention_plugin_list, '[]')
  assert.equal(empty.mention_ext, '[]')
})

test('S6：普通对话不带 mention_* 字段（字段集保持原样）', () => {
  const plain = prepareRequest({ model: 'm', messages: [{ role: 'user', content: '[x](skill://a) hi' }] })
  const agg = upstreamBody({ bot: '1' }, plain, TASK_SELECTED).option.aggregate_params
  assert.equal(agg.mention_skill_list, undefined)
  assert.equal(agg.mention_plugin_list, undefined)
  assert.equal(agg.mention_ext, undefined)
})

test('S6：多个 skill 链接去重保序', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: '[a](skill://skill-a?x=1) [b](skill://skill-b) [a2](skill://skill-a?x=2)' }],
    doubao_office_task: true,
  })
  assert.equal(
    upstreamBody({ bot: '1' }, prepared, TASK_SELECTED).option.aggregate_params.mention_skill_list,
    '["skill-a","skill-b"]',
  )
})

test('S9：任务模式补齐抓包里的默认字段，普通对话一个都不加', () => {
  const task = prepareRequest({ model: 'm', messages: [{ role: 'user', content: '任务' }], doubao_office_task: true })
  const t = upstreamBody({ bot: '1' }, task, TASK_SELECTED)
  assert.equal(t.option.is_from_click_option, false)
  assert.equal(t.option.is_from_click_softlink, false)
  assert.equal(t.option.is_select_text, false)
  assert.equal(t.option.no_replace_for_regen, false)
  assert.equal(t.option.resend_for_regen, false)
  assert.equal(t.option.shared_app_name, '')
  assert.equal(t.option.shared_app_id, '')
  assert.equal(t.ext.sub_conv_firstmet_type, '1')
  assert.equal(t.ext.collection_id, '')
  assert.equal(t.ext.commerce_credit_config_enable, '0')

  const plain = prepareRequest({ model: 'm', messages: [{ role: 'user', content: '你好' }] })
  const p = upstreamBody({ bot: '1' }, plain, TASK_SELECTED)
  for (const key of ['is_from_click_option', 'is_from_click_softlink', 'is_select_text', 'no_replace_for_regen', 'resend_for_regen', 'shared_app_name', 'shared_app_id']) {
    assert.equal(p.option[key], undefined, `普通对话不该新增 option.${key}`)
  }
  for (const key of ['sub_conv_firstmet_type', 'collection_id', 'commerce_credit_config_enable']) {
    assert.equal(p.ext[key], undefined, `普通对话不该新增 ext.${key}`)
  }
})

test('文件附件提取：支持 OpenAI file 与 file_url，仅取最后一条 user 消息，拒绝纯 file_id', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '旧消息' },
          { type: 'file', file: { file_data: 'data:text/plain;base64,b2xk', filename: 'old.txt' } },
        ],
      },
      { role: 'assistant', content: '收到' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '读这两个文件' },
          { type: 'file', file: { file_data: 'data:application/pdf;base64,JVBERi0=', filename: 'spec.pdf' } },
          { type: 'file_url', file_url: { url: 'https://example.com/a.docx', filename: 'a.docx' } },
        ],
      },
    ],
  })
  assert.equal(prepared.files.length, 2)
  assert.equal(prepared.files[0].filename, 'spec.pdf')
  assert.equal(prepared.files[1].data, 'https://example.com/a.docx')
  assert.equal(prepared.files[1].filename, 'a.docx')

  assert.throws(
    () => prepareRequest({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'file', file: { file_id: 'file-123' } }] }],
    }),
    (err) => err.status === 400 && err.code === 'unsupported_file',
  )
})
