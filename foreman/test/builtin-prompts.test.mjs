import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { builtinAgentPromptPath, builtinPrompt, listAgentPrompts } from "../src/builtin-prompts.mjs"

test("builtinAgentPromptPath：返回存在的岗位提示词绝对路径；未知名字报错", () => {
  for (const name of ["coder", "reviewer", "researcher", "acceptance"]) {
    const p = builtinAgentPromptPath(name)
    assert.ok(path.isAbsolute(p), p)
    assert.ok(fs.existsSync(p), `文件应存在：${p}`)
    const text = fs.readFileSync(p, "utf8")
    assert.match(text, /岗位提示词/, `${p} 应是独立岗位提示词（自读形态）`)
    assert.ok(!text.trim().startsWith(">"), `${p} 不应再是 blockquote 注入模板`)
  }
  // coder 覆盖编码链路关键能力，reviewer 覆盖自然语言审查报告契约（2026-12-10 起不再要求 JSON 输出），researcher 覆盖只读调研口径
  assert.match(fs.readFileSync(builtinAgentPromptPath("coder"), "utf8"), /foreman ws add/)
  assert.match(fs.readFileSync(builtinAgentPromptPath("coder"), "utf8"), /foreman pr open/)
  const reviewerText = fs.readFileSync(builtinAgentPromptPath("reviewer"), "utf8")
  assert.match(reviewerText, /阻断/)
  assert.match(reviewerText, /非阻断/)
  assert.match(reviewerText, /证据/)
  assert.doesNotMatch(reviewerText, /只包含一个 JSON 对象/, "审查报告不强制 JSON 输出（foreman 从 session db 取轮次真值）")
  assert.doesNotMatch(reviewerText, /"conclusion": "blocking\|non_blocking"/)
  const researcher = fs.readFileSync(builtinAgentPromptPath("researcher"), "utf8")
  assert.match(researcher, /只读/)
  assert.match(researcher, /证据/)
  assert.doesNotMatch(researcher, /foreman pr open|foreman ws add/, "调研岗不得承担编码动作")
  // acceptance：唯一允许跑全量的岗位，串行口径 + 失败归位三选一
  const acceptance = fs.readFileSync(builtinAgentPromptPath("acceptance"), "utf8")
  assert.match(acceptance, /串行/)
  assert.match(acceptance, /全量/)
  assert.match(acceptance, /追加评论|新建工单/)
  assert.doesNotMatch(acceptance, /foreman ws add/, "验收岗不改码不开工作区")
  // coder：全量一律禁止，不再保留「任务包要求可跑」的口子
  const coderText = fs.readFileSync(builtinAgentPromptPath("coder"), "utf8")
  assert.match(coderText, /全量测试一律禁止/)
  assert.doesNotMatch(coderText, /任务包明确要求时才跑/)
  // 未知名字：报错给外置岗位指引（~/.foreman/agents/<名称>.md 即岗位，无白名单）
  assert.throws(() => builtinAgentPromptPath("nope"), /岗位提示词缺失.*examples.*\.foreman.*agents/s)
})

test("listAgentPrompts：岗位全部来自外置（内置已不再保留），README 不算岗位", () => {
  const list = listAgentPrompts()
  const names = list.map((p) => p.name)
  // 四个标准岗位的主本已外置到 ~/.foreman/agents/，全部 external
  for (const n of ["coder", "reviewer", "researcher", "acceptance"]) {
    const hit = list.find((p) => p.name === n)
    assert.ok(hit, `应有 ${n}`)
    assert.equal(hit.source, "external", `${n} 应来自外置`)
    assert.match(hit.path, new RegExp(`\\.foreman[\\\\/]agents[\\\\/]${n}\\.md$`))
  }
  // 外置 deliver 在且路径指向固定文件夹
  const deliver = list.find((p) => p.name === "deliver")
  assert.ok(deliver, "应有外置 deliver")
  assert.equal(deliver.source, "external")
  assert.match(deliver.path, /\.foreman[\\/]agents[\\/]deliver\.md$/)
  // README 不进清单
  assert.ok(!names.includes("README"), "README 不算岗位")
  // 无重名
  assert.equal(new Set(names).size, names.length, "岗位名不应重复")
  // 路径都存在
  for (const p of list) assert.ok(fs.existsSync(p.path), `文件应存在：${p.path}`)
})

test("builtinPrompt：router 提示词含 foreman 工作会话分配口径（与首句协议呼应）", () => {
  const prompt = builtinPrompt("router")
  assert.match(prompt, /foreman session open/)
  assert.match(prompt, /独立工作会话/)
  assert.match(prompt, /子智能体分配协议/)
  assert.doesNotMatch(prompt, /CreateSession/)
  // 只编排不亲自执行：耗时任务一律派独立工作会话（2026-12-09 发图片自己调研事故）
  assert.match(prompt, /只编排，不亲自执行/)
  assert.match(prompt, /researcher/)
  assert.doesNotMatch(prompt, /自行调研/)
  // 2026-12-11 架构：路由只建 task、派 coordinator；验收/交付归交付链路
  assert.match(prompt, /--role coordinator/)
  assert.match(prompt, /通知交付助手/)
  assert.match(prompt, /task close/)
})

test("builtinPrompt：router 决策单口径——先派调研会话再判去向", () => {
  const prompt = builtinPrompt("router")
  assert.match(prompt, /决策单.*researcher 岗位/s)
  assert.match(prompt, /ready-for-agent/)
})
