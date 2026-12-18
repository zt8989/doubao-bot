// REST 层单测：不出网，用假的 fetch 验证参数拼装、结构与错误口径。
import { test } from "node:test"
import assert from "node:assert/strict"
import * as api from "../src/api.mjs"
import { GiteaApiError, request } from "../src/client.mjs"

const BASE = "http://gitea.test"
const SETTINGS = { baseUrl: BASE, token: "t0ken", tokenSource: "test" }

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })
}

function fakeFetch(handler) {
  const calls = []
  const impl = async (url, init = {}) => {
    const u = new URL(String(url))
    calls.push({ method: init.method ?? "GET", path: u.pathname, query: Object.fromEntries(u.searchParams), body: init.body })
    return handler({ method: init.method ?? "GET", path: u.pathname, query: Object.fromEntries(u.searchParams), body: init.body }, calls.length)
  }
  impl.calls = calls
  return impl
}

const issue = (over = {}) => ({
  number: 7,
  title: "t",
  state: "open",
  body: "b",
  labels: [{ id: 5, name: "ready-for-agent" }],
  assignees: [],
  user: { login: "alice" },
  comments: 0,
  html_url: `${BASE}/o/r/issues/7`,
  ...over,
})

test("listIssues：数字标签先翻成名字再按 id 过滤", async () => {
  const fetchImpl = fakeFetch(({ path }) => {
    if (path === "/api/v1/repos/o/r/labels") return json([{ id: 5, name: "ready-for-agent" }])
    if (path === "/api/v1/orgs/o/labels") return json([{ id: 3, name: "needs-triage" }])
    if (path === "/api/v1/repos/o/r/issues") {
      return json([issue(), issue({ number: 8, labels: [{ id: 3, name: "needs-triage" }] })])
    }
    return json({ message: "unexpected" }, 500)
  })
  const list = await api.listIssues("o/r", { labels: "5", opts: { settings: SETTINGS, fetchImpl } })
  assert.deepEqual(list.map((i) => i.number), [7])
  const issueCall = fetchImpl.calls.find((c) => c.path === "/api/v1/repos/o/r/issues")
  assert.equal(issueCall.query.labels, "ready-for-agent")
  assert.equal(list[0].body, undefined, "列表不回正文")
})

test("listIssues：标签 id 不存在时报 not_found，而不是静默全量", async () => {
  const fetchImpl = fakeFetch(({ path }) => {
    if (path === "/api/v1/repos/o/r/labels") return json([{ id: 18, name: "enhancement" }])
    if (path === "/api/v1/orgs/o/labels") return json([], 404)
    return json([])
  })
  await assert.rejects(
    api.listIssues("o/r", { labels: "5", opts: { settings: SETTINGS, fetchImpl } }),
    (e) => e instanceof GiteaApiError && e.code === "not_found" && /标签 id 5/.test(e.message),
  )
})

test("listLabels：仓库标签并入组织标签", async () => {
  const fetchImpl = fakeFetch(({ path }) => {
    if (path === "/api/v1/repos/o/r/labels") return json([{ id: 18, name: "enhancement" }])
    if (path === "/api/v1/orgs/o/labels") return json([{ id: 3, name: "needs-triage" }, { id: 18, name: "enhancement" }])
    return json([])
  })
  const labels = await api.listLabels({ repo: "o/r", opts: { settings: SETTINGS, fetchImpl } })
  assert.deepEqual(
    labels.map((l) => [l.id, l.name, l.scope]),
    [[18, "enhancement", "repo"], [3, "needs-triage", "org"]],
  )
})

test("listLabels：组织标签接口 404 时只回仓库标签", async () => {
  const fetchImpl = fakeFetch(({ path }) => {
    if (path === "/api/v1/repos/o/r/labels") return json([{ id: 18, name: "enhancement" }])
    if (path === "/api/v1/orgs/o/labels") return json({ message: "not found" }, 404)
    return json([])
  })
  const labels = await api.listLabels({ repo: "o/r", opts: { settings: SETTINGS, fetchImpl } })
  assert.deepEqual(labels.map((l) => l.name), ["enhancement"])
})

test("editIssue：ref 更新工单右侧分支字段并保留返回值", async () => {
  const fetchImpl = fakeFetch(({ method, path }) => {
    if (method === "PATCH" && path === "/api/v1/repos/o/r/issues/7") return json(issue({ ref: "fix/issue-7" }))
    return json({ message: "unexpected" }, 500)
  })
  const out = await api.editIssue("o/r", 7, { ref: "fix/issue-7" }, { opts: { settings: SETTINGS, fetchImpl } })
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].body), { ref: "fix/issue-7" })
  assert.equal(out.ref, "fix/issue-7")
})

test("createIssueBranch：显式传入的分支名原样使用，并回写工单右侧 ref", async () => {
  let created = false
  const fetchImpl = fakeFetch(({ method, path }) => {
    if (method === "GET" && path === "/api/v1/repos/o/r/issues/7") return json(issue({ title: "Fix login" }))
    if (method === "GET" && path === "/api/v1/repos/o/r") return json({ default_branch: "main" })
    if (method === "GET" && path === "/api/v1/repos/o/r/branches/sit-20270107") {
      return created ? json({ name: "sit-20270107" }) : json({ message: "not found" }, 404)
    }
    if (method === "POST" && path === "/api/v1/repos/o/r/branches") {
      created = true
      return json({ name: "sit-20270107" }, 201)
    }
    if (method === "PATCH" && path === "/api/v1/repos/o/r/issues/7") {
      return json(issue({ ref: "sit-20270107" }))
    }
    return json({ message: "unexpected" }, 500)
  })
  const out = await api.createIssueBranch("o/r", 7, {
    name: "sit-20270107",
    base: "master",
    opts: { settings: SETTINGS, fetchImpl },
  })
  const postIndex = fetchImpl.calls.findIndex((c) => c.method === "POST" && c.path === "/api/v1/repos/o/r/branches")
  const patchIndex = fetchImpl.calls.findIndex((c) => c.method === "PATCH" && c.path === "/api/v1/repos/o/r/issues/7")
  assert.ok(postIndex >= 0 && patchIndex > postIndex, "必须先建分支，再更新工单 ref")
  assert.deepEqual(JSON.parse(fetchImpl.calls[postIndex].body), {
    new_branch_name: "sit-20270107",
    old_branch_name: "master",
  })
  assert.deepEqual(JSON.parse(fetchImpl.calls[patchIndex].body), { ref: "sit-20270107" })
  assert.equal(out.branch, "sit-20270107")
  assert.match(out.url, /\/src\/branch\/sit-20270107$/)
})

test("createIssueBranch：不传 name 时按工单标题自动命名 issue-{n}-{slug}", async () => {
  let created = false
  const fetchImpl = fakeFetch(({ method, path }) => {
    if (method === "GET" && path === "/api/v1/repos/o/r/issues/7") return json(issue({ title: "Fix login" }))
    if (method === "GET" && path === "/api/v1/repos/o/r") return json({ default_branch: "main" })
    if (method === "GET" && path === "/api/v1/repos/o/r/branches/issue-7-fix-login") {
      return created ? json({ name: "issue-7-fix-login" }) : json({ message: "not found" }, 404)
    }
    if (method === "POST" && path === "/api/v1/repos/o/r/branches") {
      created = true
      return json({ name: "issue-7-fix-login" }, 201)
    }
    if (method === "PATCH" && path === "/api/v1/repos/o/r/issues/7") return json(issue({ ref: "issue-7-fix-login" }))
    return json({ message: "unexpected" }, 500)
  })
  const out = await api.createIssueBranch("o/r", 7, { opts: { settings: SETTINGS, fetchImpl } })
  assert.equal(out.branch, "issue-7-fix-login")
  assert.equal(out.base, "main")
  const post = fetchImpl.calls.find((c) => c.method === "POST" && c.path === "/api/v1/repos/o/r/branches")
  assert.equal(JSON.parse(post.body).new_branch_name, "issue-7-fix-login")
})

test("createIssueBranch：中文标题无 ASCII 词时自动命名回落为纯 issue-{n}", async () => {
  let created = false
  const fetchImpl = fakeFetch(({ method, path }) => {
    if (method === "GET" && path === "/api/v1/repos/o/r/issues/9") return json(issue({ number: 9, title: "修复登录" }))
    if (method === "GET" && path === "/api/v1/repos/o/r") return json({ default_branch: "main" })
    if (method === "GET" && path === "/api/v1/repos/o/r/branches/issue-9") {
      return created ? json({ name: "issue-9" }) : json({ message: "not found" }, 404)
    }
    if (method === "POST" && path === "/api/v1/repos/o/r/branches") {
      created = true
      return json({ name: "issue-9" }, 201)
    }
    if (method === "PATCH" && path === "/api/v1/repos/o/r/issues/9") return json(issue({ number: 9, ref: "issue-9" }))
    return json({ message: "unexpected" }, 500)
  })
  const out = await api.createIssueBranch("o/r", 9, { opts: { settings: SETTINGS, fetchImpl } })
  assert.equal(out.branch, "issue-9")
})

test("createIssueBranch：非法分支名直接拒绝，不发建分支请求", async () => {
  for (const bad of [".hidden", "trail/", "name.lock", "has space", "bad!name", "中文"]) {
    const fetchImpl = fakeFetch(({ path }) => {
      if (path === "/api/v1/repos/o/r/issues/7") return json(issue({ title: "Fix login" }))
      return json({ message: "unexpected" }, 500)
    })
    await assert.rejects(
      api.createIssueBranch("o/r", 7, { name: bad, opts: { settings: SETTINGS, fetchImpl } }),
      (e) => e instanceof GiteaApiError && e.code === "argument_error" && e.message.includes("分支名不合法"),
      `应拒绝非法分支名: ${bad}`,
    )
    assert.equal(fetchImpl.calls.some((c) => c.method === "POST"), false, `不应为 ${bad} 发 POST`)
  }
})

test("createIssueBranch：保护规则 500 空消息给出明确口径与绕行步骤", async () => {
  const fetchImpl = fakeFetch(({ method, path }) => {
    if (method === "GET" && path === "/api/v1/repos/o/r/issues/7") return json(issue({ title: "Fix login" }))
    if (method === "GET" && path === "/api/v1/repos/o/r") return json({ default_branch: "main" })
    if (method === "GET" && path.endsWith("/branches/sit-20270107")) return json({ message: "not found" }, 404)
    if (method === "POST" && path === "/api/v1/repos/o/r/branches") return new Response("", { status: 500, statusText: "Internal Server Error" })
    return json({ message: "unexpected" }, 500)
  })
  await assert.rejects(
    api.createIssueBranch("o/r", 7, { name: "sit-20270107", opts: { settings: SETTINGS, fetchImpl } }),
    (e) =>
      e instanceof GiteaApiError &&
      e.status === 500 &&
      /分支名命中保护规则（Gitea 保护钩子拒绝），无法经 API 创建/.test(e.message) &&
      /DELETE \/api\/v1\/repos\/\{o\}\/\{r\}\/branch_protections\/\{name\}/.test(e.message) &&
      /POST \/api\/v1\/repos\/\{o\}\/\{r\}\/branch_protections/.test(e.message),
  )
})

test("createIssueBranch：500 带 message 时把响应 message 透出来", async () => {
  const fetchImpl = fakeFetch(({ method, path }) => {
    if (method === "GET" && path === "/api/v1/repos/o/r/issues/7") return json(issue({ title: "Fix login" }))
    if (method === "GET" && path === "/api/v1/repos/o/r") return json({ default_branch: "main" })
    if (method === "GET" && path.endsWith("/branches/fix-x")) return json({ message: "not found" }, 404)
    if (method === "POST" && path === "/api/v1/repos/o/r/branches") {
      return json({ message: "protected branch hook declined" }, 500)
    }
    return json({ message: "unexpected" }, 500)
  })
  await assert.rejects(
    api.createIssueBranch("o/r", 7, { name: "fix-x", opts: { settings: SETTINGS, fetchImpl } }),
    (e) => e instanceof GiteaApiError && e.status === 500 && /protected branch hook declined/.test(e.message),
  )
})

test("editIssueLabels：--label-add needs-triage 用组织标签 id 发 POST", async () => {
  let wrote = false
  const fetchImpl = fakeFetch(({ method, path }) => {
    if (path === "/api/v1/repos/o/r/labels") return json([{ id: 18, name: "enhancement" }])
    if (path === "/api/v1/orgs/o/labels") return json([{ id: 3, name: "needs-triage" }])
    if (path === "/api/v1/repos/o/r/issues/7/labels" && method === "POST") {
      wrote = true
      return json([])
    }
    if (path === "/api/v1/repos/o/r/issues/7") {
      return json(
        issue({
          labels: wrote
            ? [{ id: 18, name: "enhancement" }, { id: 3, name: "needs-triage" }]
            : [{ id: 18, name: "enhancement" }],
        }),
      )
    }
    return json({ message: "unexpected" }, 500)
  })
  const out = await api.editIssueLabels("o/r", 7, { add: ["needs-triage"], opts: { settings: SETTINGS, fetchImpl } })
  const post = fetchImpl.calls.find((c) => c.method === "POST" && c.path.endsWith("/labels"))
  assert.deepEqual(JSON.parse(post.body), { labels: [3] })
  assert.equal(out.changed, true)
  assert.deepEqual(out.labels.map((l) => l.name), ["enhancement", "needs-triage"])
})

test("mergePull：已合并直接 empty_result，不再发 merge", async () => {
  const fetchImpl = fakeFetch(({ path }) => {
    if (path === "/api/v1/repos/o/r/pulls/9") return json({ number: 9, state: "closed", merged: true })
    return json({ message: "should not merge" }, 500)
  })
  await assert.rejects(
    api.mergePull("o/r", 9, { opts: { settings: SETTINGS, fetchImpl } }),
    (e) => e instanceof GiteaApiError && e.code === "empty_result" && /无需重复合并/.test(e.message),
  )
  assert.equal(fetchImpl.calls.filter((c) => c.method === "POST").length, 0)
})

test("setIssueState：已是目标状态时报 empty_result", async () => {
  const fetchImpl = fakeFetch(() => json(issue({ state: "closed" })))
  await assert.rejects(
    api.setIssueState("o/r", 7, "closed", { opts: { settings: SETTINGS, fetchImpl } }),
    (e) => e.code === "empty_result" && /无需重复关闭/.test(e.message),
  )
})

test("request：401 归一为 auth_required 且不泄露令牌", async () => {
  const fetchImpl = fakeFetch(() => json({ message: "token is expired" }, 401))
  await assert.rejects(
    request("/api/v1/version", { settings: SETTINGS, fetchImpl }),
    (e) =>
      e instanceof GiteaApiError &&
      e.code === "auth_required" &&
      e.status === 401 &&
      !e.message.includes("t0ken"),
  )
})

test("request：GET 网络级失败重试一次，第二次成功", async () => {
  const fetchImpl = fakeFetch((_, n) => {
    if (n === 1) throw new TypeError("fetch failed")
    return json({ version: "1.23.0" })
  })
  const out = await request("/api/v1/version", { settings: SETTINGS, fetchImpl, retryDelay: 0 })
  assert.deepEqual(out, { version: "1.23.0" })
  assert.equal(fetchImpl.calls.length, 2)
})

test("request：非幂等方法网络级失败不重试，一次即抛", async () => {
  const fetchImpl = fakeFetch(() => {
    throw new TypeError("fetch failed")
  })
  await assert.rejects(
    request("/api/v1/repos/o/r/issues", { method: "POST", body: { title: "t" }, settings: SETTINGS, fetchImpl, retryDelay: 0 }),
    (e) => e instanceof GiteaApiError && e.code === "network_error" && /fetch failed/.test(e.message),
  )
  assert.equal(fetchImpl.calls.length, 1)
})

test("request：GET 两次网络级失败则抛出，共调用 2 次", async () => {
  const fetchImpl = fakeFetch(({ path }) => {
    if (path === "/api/v1/repos/yyzl/win-ai-harness/pulls") throw new TypeError("fetch failed")
    return json([])
  })
  await assert.rejects(
    request("/api/v1/repos/yyzl/win-ai-harness/pulls", { settings: SETTINGS, fetchImpl, retryDelay: 0 }),
    (e) => e instanceof GiteaApiError && e.code === "network_error",
  )
  assert.equal(fetchImpl.calls.length, 2)
})

test("request：超时 abort 不重试", async () => {
  const fetchImpl = fakeFetch(() => {
    const e = new Error("This operation was aborted")
    e.name = "AbortError"
    throw e
  })
  await assert.rejects(
    request("/api/v1/version", { settings: SETTINGS, fetchImpl, retryDelay: 0 }),
    (e) => e instanceof GiteaApiError && e.code === "timeout",
  )
  assert.equal(fetchImpl.calls.length, 1)
})

// 响应头已收到、响应体中途断链的 Response：text() 抛 TypeError terminated（线上 mergeWatch 实证场景）。
function bodyBrokenResponse() {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"version"'))
      controller.error(new TypeError("terminated"))
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "application/json" } })
}

test("request：GET 响应体断链（terminated）重试一次，第二次成功", async () => {
  const fetchImpl = fakeFetch((_, n) => (n === 1 ? bodyBrokenResponse() : json({ version: "1.23.0" })))
  const out = await request("/api/v1/version", { settings: SETTINGS, fetchImpl, retryDelay: 0 })
  assert.deepEqual(out, { version: "1.23.0" })
  assert.equal(fetchImpl.calls.length, 2)
})

test("request：GET 响应体两次断链则抛 network_error，共调用 2 次", async () => {
  const fetchImpl = fakeFetch(() => bodyBrokenResponse())
  await assert.rejects(
    request("/api/v1/version", { settings: SETTINGS, fetchImpl, retryDelay: 0 }),
    (e) => e instanceof GiteaApiError && e.code === "network_error" && /terminated/.test(e.message),
  )
  assert.equal(fetchImpl.calls.length, 2)
})

test("request：非幂等方法响应体断链不重试，一次即抛", async () => {
  const fetchImpl = fakeFetch(() => bodyBrokenResponse())
  await assert.rejects(
    request("/api/v1/repos/o/r/issues", { method: "POST", body: { title: "t" }, settings: SETTINGS, fetchImpl, retryDelay: 0 }),
    (e) => e instanceof GiteaApiError && e.code === "network_error",
  )
  assert.equal(fetchImpl.calls.length, 1)
})

test("createIssue：标签名字翻成 id，里程碑用数字 id", async () => {
  const fetchImpl = fakeFetch(({ method, path, body }) => {
    if (path === "/api/v1/repos/o/r/milestones") return json([{ id: 4, title: "1126" }])
    if (path === "/api/v1/repos/o/r/labels") return json([{ id: 18, name: "enhancement" }])
    if (path === "/api/v1/orgs/o/labels") return json([{ id: 3, name: "needs-triage" }])
    if (path === "/api/v1/repos/o/r/issues" && method === "POST") {
      const payload = JSON.parse(body)
      assert.deepEqual(payload, { title: "T", body: "B", labels: [3], milestone: 4 })
      return json(issue({ number: 11, title: "T" }))
    }
    return json({}, 500)
  })
  const created = await api.createIssue("o/r", {
    title: "T",
    body: "B",
    labels: ["needs-triage"],
    milestone: 4,
    opts: { settings: SETTINGS, fetchImpl },
  })
  assert.equal(created.number, 11)
})

test("createPull：draft 用 WIP 前缀模拟，返回 number/url", async () => {
  const fetchImpl = fakeFetch(({ method, path, body }) => {
    if (path === "/api/v1/repos/o/r/pulls" && method === "POST") {
      assert.equal(JSON.parse(body).title, "WIP: 草稿")
      return json({ number: 12, html_url: `${BASE}/o/r/pulls/12` })
    }
    return json({}, 500)
  })
  const pr = await api.createPull("o/r", { base: "main", head: "b", title: "草稿", draft: true, opts: { settings: SETTINGS, fetchImpl } })
  assert.equal(pr.number, 12)
  assert.equal(pr.url, `${BASE}/o/r/pulls/12`)
})

test("pr-view：state/head/comments 映射正常", async () => {
  const fetchImpl = fakeFetch(({ path }) => {
    if (path === "/api/v1/repos/o/r/pulls/9") {
      return json({
        number: 9,
        title: "P",
        state: "closed",
        merged: false,
        mergeable: true,
        merge_base: "sha1",
        head: { label: "feat/x", ref: "refs/pull/9/head", sha: "sha1" },
        base: { label: "main", ref: "main", sha: "base" },
        changed_files: 2,
        user: { login: "bob" },
        html_url: `${BASE}/o/r/pulls/9`,
      })
    }
    if (path === "/api/v1/repos/o/r/issues/9/comments") return json([])
    if (path === "/api/v1/repos/o/r/pulls/9/commits") return json([])
    return json({}, 500)
  })
  const pr = await api.viewPull("o/r", 9, { opts: { settings: SETTINGS, fetchImpl } })
  assert.equal(pr.state, "closed")
  assert.equal(pr.head, "feat/x")
  assert.equal(pr.base, "main")
  assert.equal(pr.mergeNote, "合并请求已关闭，无法合并")
  assert.equal(pr.filesCount, 2)
  assert.deepEqual(pr.comments, [])
})

test("pullDiff：.diff 端点返回原始文本（非 JSON 回落字符串）", async () => {
  const fetchImpl = fakeFetch(({ path }) => {
    if (path === "/api/v1/repos/o/r/pulls/12.diff") {
      return new Response("diff --git a/src/X.java b/src/X.java\n--- a/src/X.java\n+++ b/src/X.java\n@@ -1,2 +1,3 @@\n-old\n+new\n", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      })
    }
    return json({}, 500)
  })
  const diff = await api.pullDiff("o/r", 12, { opts: { settings: SETTINGS, fetchImpl } })
  assert.match(diff, /^\+new$/m)
  const call = fetchImpl.calls[0]
  assert.equal(call.path, "/api/v1/repos/o/r/pulls/12.diff")
})
