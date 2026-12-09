// 目录级构建互斥锁（#11）：同目录排队、持锁者信息、死持有者接管、退出释放。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { lockPathFor, tryAcquire, release, acquireWithWait, readHolder, holderAlive } from "../src/buildlock.mjs"

function tmpDir() {
  process.env.FOREMAN_BUILD_LOCK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-buildlock-"))
  return process.env.FOREMAN_BUILD_LOCK_DIR
}

test("tryAcquire/release：同目录互斥、释放后可再持、释放只认自己 pid", () => {
  const lockHome = tmpDir()
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-bl-dir-"))
    const me = { pid: process.pid, session: "验收-1650", cmd: "mvn test" }
    const first = tryAcquire(dir, me)
    assert.equal(first.ok, true)
    // 别人（活 pid=自己）再抢：失败并带回持有者信息
    const second = tryAcquire(dir, { pid: process.pid, session: "外部会话", cmd: "mvn package" })
    assert.equal(second.ok, false)
    assert.match(JSON.stringify(second.holder), /验收-1650/)
    // 锁按 realpath 哈希：同目录的相对/绝对路径拿到同一把
    assert.equal(lockPathFor(dir), lockPathFor(path.join(dir, "sub", "..")))
    release(dir, me)
    assert.equal(readHolder(lockPathFor(dir)), null, "释放后锁文件删除")
    // 只认自己 pid：写一把别人的锁，release 不删
    fs.writeFileSync(lockPathFor(dir), JSON.stringify({ pid: process.pid + 1, session: "别人" }))
    release(dir, me)
    assert.ok(readHolder(lockPathFor(dir)), "别人的锁不动")
  } finally {
    fs.rmSync(lockHome, { recursive: true, force: true })
  }
})

test("死持有者接管：pid 不存在的锁被下一个等锁者清场重持", () => {
  const lockHome = tmpDir()
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-bl-dead-"))
    fs.writeFileSync(lockPathFor(dir), JSON.stringify({ pid: 999999999, session: "僵死会话", cmd: "mvn package", acquiredAt: "2026-12-09T00:00:00Z" }))
    assert.equal(holderAlive({ pid: 999999999 }), false)
    const r = tryAcquire(dir, { pid: process.pid, session: "验收-1650" })
    assert.equal(r.ok, true, "死锁被接管")
    assert.equal(readHolder(lockPathFor(dir)).session, "验收-1650")
  } finally {
    fs.rmSync(lockHome, { recursive: true, force: true })
  }
})

test("acquireWithWait：被占时等待并在窗口内拿到；超时报持有者（fail-fast）", async () => {
  const lockHome = tmpDir()
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-bl-wait-"))
    // 占 1 tick 后由「死持有者接管」路径放行：占位 pid 写成自己再手动释放——用释放回调模拟
    const me = { pid: process.pid, session: "先来" }
    assert.equal(tryAcquire(dir, me).ok, true)
    let waits = 0
    const got = await acquireWithWait(dir, { pid: process.pid, session: "后来" }, {
      waitMs: 60000, pollMs: 10,
      sleep: async () => { waits++; release(dir, me) }, // 第 1 次等待时释放，第 2 轮拿到
      onWait: () => {},
    })
    assert.equal(got.ok, true)
    assert.ok(waits >= 1, "确实等过")
    release(dir, { pid: process.pid })

    // fail-fast：别人活着持锁，waitMs=0 立即超时并报持有者
    assert.equal(tryAcquire(dir, { pid: process.pid, session: "占着" }).ok, true)
    await assert.rejects(
      () => acquireWithWait(dir, { pid: process.pid + 999999 }, { waitMs: 0, pollMs: 10, sleep: async () => {} }),
      /build-lock-busy|目录构建锁被占/,
    )
  } finally {
    fs.rmSync(lockHome, { recursive: true, force: true })
  }
})
