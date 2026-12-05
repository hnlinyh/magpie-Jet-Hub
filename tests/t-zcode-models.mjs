/**
 * 第 8 类 vendor 补丁的回归护栏：`fetchZcodeModels` 必须把最新模型（GLM-5.4）列出来。
 *
 * 背景（2026-12-04，用户报「Jet Hub 的 zcode 拿不到最新模型」）：上游
 * `GET /api/v1/client/configs` 的 `data.builtinModels` 仍只列 `GLM-5.3` /
 * `GLM-5.3-Flash`，最新旗舰 `GLM-5.4` 只在 `data.configs.builtin_provider_config_json`
 * 指向的 provider config（r52）的 `providerConfigRules.providerRules[]` 里。
 * 补丁前 `fetchZcodeModels` 只读 `builtinModels` ⇒ 永远看不到 5.4。
 *
 * 判据刻意用**假上游**（stub fetch）而不是真打网络：
 *   - 补丁的契约是「按 `configs` 给的 URL 再取一次、并入 coding-plan 模型」，
 *     与真实 r52 的字段形状一致即可验证；真打网络会让用例依赖外部状态。
 *   - 三条：① GLM-5.4 被并入且能力按 modelRules 合并；② builtinModels 既有条目原样保留、
 *     不被 5.4 覆盖也不重复；③ provider config 取不到时**只**剩 builtinModels（与上游原行为一致）。
 *
 * 用法：node tests/t-zcode-models.mjs
 */
import { fetchZcodeModels } from '../vendor/lib/zcode-upstream.js'

let total = 0
let failed = 0
function ok(cond, label, extra) {
  total++
  if (cond) console.log(`  ✓ ${label}`)
  else {
    failed++
    console.log(`  ✗ ${label}${extra === undefined ? '' : ` — ${extra}`}`)
  }
}

const json = (v, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } })

const cred = { zcode_jwt: 'jwt', device_mid: 'dev-1', app_version: '3.18.2' }

// r52 的真实形状（裁剪到本用例用得到的规则；顺序与实测一致 —— 后写的覆盖先写的）
const PLAN_CONFIG = {
  revision: 52,
  config: {
    providerConfigRules: {
      providerRules: [
        // 会被并入（编码 / 团队订阅，两站同表）
        { providerId: 'account:zai-individual-coding-plan', config: { builtinModelIds: ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash'] } },
        { providerId: 'account:zai-team-coding-plan', config: { builtinModelIds: ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash'] } },
        // 必须被忽略：start-plan（免费）/ off-peak / highspeed
        { providerId: 'account:zai-start-plan', config: { builtinModelIds: ['GLM-5.4', 'GLM-5.3-Flash', 'GLM-5.2', 'GLM-5-Turbo'] } },
        { providerId: 'account:zai-offpeak-idle-plan', config: { builtinModelIds: ['GLM-5.3', 'GLM-5.3-Flash'] } },
      ],
    },
    modelConfigRules: {
      modelRules: [
        { modelMatch: '.*', config: { properties: { contextWindow: 1000000 }, optionSpecs: { maxOutputTokens: { max: 128000 }, reasoningLevel: { values: ['disabled', 'enabled'] } } } },
        { modelMatch: '(?:.*/)?glm[^/]*', config: { properties: { inputFormat: { supportsImage: true } }, optionSpecs: { reasoningLevel: { values: ['low', 'high', 'max'] } } } },
        { modelMatch: '.*glm-5\\.4.*', config: { properties: { contextWindow: 500000 } } },
      ],
    },
  },
}

const BUILTIN = {
  data: {
    builtinModels: {
      0: { modelId: 'GLM-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxCompletionTokens: 128000, capabilities: {}, reasoning: { levels: { low: {}, max: {}, high: {} }, defaultLevel: 'max' } },
      1: { modelId: 'GLM-5.3-Flash', name: 'GLM-5.3-Flash', contextWindow: 1000000, maxCompletionTokens: 128000, capabilities: { vision: true }, reasoning: { levels: { low: {}, max: {}, high: {} }, defaultLevel: 'max' } },
    },
    configs: { builtin_provider_config_json: 'https://cdn.example/zcode-builtin.json', captcha: {} },
  },
}

/** 一个按 URL 分派、可分别关闭 plan-config 的假 fetch。 */
function makeFetch({ planOk = true } = {}) {
  const seen = []
  const impl = async (input) => {
    const url = String(input instanceof Request ? input.url : input)
    seen.push(url)
    if (url.includes('/api/v1/client/configs')) return json(BUILTIN)
    if (url === 'https://cdn.example/zcode-builtin.json') {
      return planOk ? json(PLAN_CONFIG) : json({ error: 'gone' }, 404)
    }
    return json({ error: 'unexpected' }, 404)
  }
  impl.seen = seen
  return impl
}

console.log('· 1  provider config 的 coding-plan 模型（含 GLM-5.4）被并入，builtinModels 原样保留')
{
  const f = makeFetch()
  const got = await fetchZcodeModels(cred, f)
  const ids = (got ?? []).map((m) => m.id)
  ok(Array.isArray(got), '返回数组')
  ok(ids.includes('GLM-5.4'), 'GLM-5.4 出现在目录里', JSON.stringify(ids))
  ok(ids.includes('GLM-5.3') && ids.includes('GLM-5.3-Flash'), 'builtinModels 的 5.3 / 5.3-Flash 仍在')
  ok(ids.filter((id) => id === 'GLM-5.3').length === 1, 'GLM-5.3 不重复（builtinModels 与 providerRules 都有它）', JSON.stringify(ids))
  ok(ids.length === 3, '目录恰好 3 条（5.4 + 5.3 + 5.3-Flash）', JSON.stringify(ids))

  const m54 = got.find((m) => m.id === 'GLM-5.4')
  ok(m54?.contextWindow === 500000, 'GLM-5.4 上下文窗口取 modelRules 的 500000（后写覆盖先写）', m54?.contextWindow)
  ok(m54?.maxTokens === 128000, 'GLM-5.4 输出上限 128000', m54?.maxTokens)
  ok(m54?.supportsImage === true, 'GLM-5.4 支持图片（glm 家族规则）', m54?.supportsImage)
  ok(JSON.stringify(m54?.reasoningLevels) === '["low","high","max"]', 'GLM-5.4 思考档位是 low/high/max（disabled/enabled 不算档位）', JSON.stringify(m54?.reasoningLevels))

  const m53 = got.find((m) => m.id === 'GLM-5.3-Flash')
  ok(m53?.supportsImage === true && m53?.defaultReasoningLevel === 'max', 'GLM-5.3-Flash 的 builtin 字段未被覆盖', JSON.stringify(m53))

  ok(f.seen.some((u) => u === 'https://cdn.example/zcode-builtin.json'), '按 configs 给的 URL 取了 provider config')
}

console.log('· 2  provider config 取不到（404）时退回 builtinModels —— 与上游原行为逐字一致')
{
  const f = makeFetch({ planOk: false })
  const got = await fetchZcodeModels(cred, f)
  const ids = (got ?? []).map((m) => m.id)
  ok(JSON.stringify(ids) === '["GLM-5.3","GLM-5.3-Flash"]', '只剩 builtinModels 的两条', JSON.stringify(ids))
}

console.log('· 3  configs 没给 provider config URL 时不发第二跳')
{
  const f = async (input) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('/api/v1/client/configs')) return json({ data: { builtinModels: { 0: { modelId: 'GLM-5.3', contextWindow: 1000000, maxCompletionTokens: 128000 } } } })
    return json({ error: 'unexpected' }, 404)
  }
  const got = await fetchZcodeModels(cred, f)
  ok(got?.length === 1 && got[0].id === 'GLM-5.3', '只有 builtinModels 那一条', JSON.stringify(got))
}

console.log(`\n${failed === 0 ? '✓ 全部通过' : `✗ ${failed} 项失败`}（${total} 项：zcode 模型目录补读 provider config）`)
process.exit(failed === 0 ? 0 : 1)
