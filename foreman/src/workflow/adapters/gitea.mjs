// Gitea 工单/PR 适配器：workflow 只通过它读写工单与 PR。
// 换 Jira / GitLab 时照这个形状再写一个即可。
import { listPulls, listIssues, viewIssue, viewPr, pullPrDiff, mergePr, closeIssue, createPr, commentIssue, editLabels, createIssue, editIssue, assign } from "../../gitea.mjs"

export class GiteaTrackerAdapter {
  constructor({ impl = {} } = {}) {
    this.impl = { listPulls, listIssues, viewIssue, viewPr, pullPrDiff, mergePr, closeIssue, createPr, commentIssue, editLabels, createIssue, editIssue, assign, ...impl }
    // 能力位：issueRef = 工单有「右侧分支」字段（Gitea 有；GitHub/Jira 没有，实现时别硬造）。
    // assignee = 工单可改指派人（接单认领用；没有这概念的 tracker 置 false，流程自动跳过）。
    this.capabilities = { issueRef: true, assignee: true }
  }

  viewIssue(repo, number) {
    return this.impl.viewIssue(repo, number)
  }

  viewPr(repo, number) {
    return this.impl.viewPr(repo, number)
  }

  // PR diff 原文：存量接口变更巡检（apiWatch）用。
  pullPrDiff(repo, number) {
    return this.impl.pullPrDiff(repo, number)
  }

  listIssues(repo, opts) {
    return this.impl.listIssues(repo, opts)
  }

  listPulls(repo, opts) {
    return this.impl.listPulls(repo, opts)
  }

  mergePr(repo, pr, opts) {
    return this.impl.mergePr(repo, pr, opts)
  }

  closeIssue(repo, number) {
    return this.impl.closeIssue(repo, number)
  }

  createPr(args) {
    return this.impl.createPr(args)
  }

  commentIssue(repo, number, body) {
    return this.impl.commentIssue(repo, number, body)
  }

  // 建单（一条龙的起点）与改单字段（Issue.ref 等）。缺省实现透传；换 tracker 时按需实现，
  // 服务端对 editIssue 一律先看能力位再调，GitHub 类没有 ref 字段的实现不会被打到。
  createIssue(repo, args) {
    return this.impl.createIssue(repo, args)
  }

  editIssue(repo, number, patch) {
    return this.impl.editIssue(repo, number, patch)
  }

  // 关单时摘接单标签：标签是 close 节点的产物，由它自己收。
  editLabels(repo, number, opts) {
    return this.impl.editLabels(repo, number, opts)
  }

  // 认领工单：把当前用户加进指派人（add 语义，不撤他人）。已在指派里时 impl 抛 empty_result，
  // 调用方按幂等收。换 tracker 没有指派概念时实现为空 + capabilities.assignee = false。
  assign(repo, number, username) {
    return this.impl.assign(repo, number, username)
  }

  async on() {
    // Gitea 侧没有生命周期善后：关单由流程显式调用 closeIssue。
  }
}
