// 目录级构建互斥锁（2026-12-09 路由清单 #11）：同一 checkout 里多会话并发构建会互踩
//（mvn package/test 同时跑，target/classes 被清场，全量作废）。锁按目录 realpath 哈希
// 落在 ~/.foreman/build-locks/（不进仓库、跨会话可见）；持锁进程死掉由下一个等锁者接管。
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"

// 锁目录：测试可用 FOREMAN_BUILD_LOCK_DIR 指到 tmp。
export function lockDir() {
  return String(process.env.FOREMAN_BUILD_LOCK_DIR ?? "").trim()
    || path.join(os.homedir(), ".foreman", "build-locks")
}

export function lockPathFor(dir) {
  const real = fs.realpathSync(String(dir))
  const key = crypto.createHash("sha1").update(real).digest("hex").slice(0, 16)
  return path.join(lockDir(), `${key}.lock`)
}

export function readHolder(lockFile) {
  try {
    return JSON.parse(fs.readFileSync(lockFile, "utf8"))
  } catch {
    return null
  }
}

export function holderAlive(holder) {
  const pid = Number(holder?.pid ?? 0)
  if (!pid || pid === 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// 尝试持锁一次：锁不存在（或持有者已死，清场后）就写入自己；EEXIST = 别人活着持着。
export function tryAcquire(dir, holder = {}) {
  const file = lockPathFor(dir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const prev = readHolder(file)
  if (prev && !holderAlive(prev)) {
    try { fs.unlinkSync(file) } catch {}
  }
  const now = new Date().toISOString()
  try {
    fs.writeFileSync(file, JSON.stringify({ ...holder, acquiredAt: now }), { flag: "wx" })
    return { ok: true, file, acquiredAt: now }
  } catch (e) {
    if (e.code === "EEXIST") return { ok: false, holder: readHolder(file) ?? {}, file }
    throw e
  }
}

// 只释放自己的锁（pid 对得上才删），防止误删后来者的锁。
export function release(dir, holder = {}) {
  const file = lockPathFor(dir)
  const cur = readHolder(file)
  if (cur && Number(cur.pid) === Number(holder.pid)) {
    try { fs.unlinkSync(file) } catch {}
  }
  return { ok: true }
}

export function holderLine(holder = {}) {
  return `${holder.session || `pid=${holder.pid ?? "?"}`}（${holder.cmd ?? "?"}，自 ${holder.acquiredAt ?? "?"} 起）`
}

// 等锁：拿到为止或超时；每个 pollMs 看一眼（顺带接管死持有者）。
export async function acquireWithWait(dir, holder = {}, { waitMs = 90 * 60000, pollMs = 5000, onWait = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const started = Date.now()
  for (;;) {
    const r = tryAcquire(dir, holder)
    if (r.ok) return r
    if (Date.now() - started >= waitMs) {
      const err = new Error(`目录构建锁被占：${dir}，持有者 ${holderLine(r.holder)}；已等 ${Math.round((Date.now() - started) / 60000)} 分钟超时放弃`)
      err.code = "build-lock-busy"
      err.holder = r.holder
      throw err
    }
    onWait(r.holder ?? {})
    await sleep(pollMs)
  }
}
