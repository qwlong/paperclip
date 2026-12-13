# 依赖阻塞期间叫得醒「点名的解阻人」· spec

日期:2026-12-13 · 分支 `fix/blocked-dependency-wake` · 基线 fork/master `4165a46dd`(#57,线上版本)

## 1. 事故与数据

MEM-3450(assignee engineer-everlitpets,blocked)被 QA 审核单 MEM-3454 挡住;MEM-3454 在等 GM 在
MEM-3450 上批准 PR #1208。QA 12-12 12:01 在 MEM-3450 评论里用 `[@GM](agent://…)` 点名 GM,
12-13 15:56 人工 `POST /agents/<GM>/wakeup`(payload.issueId=MEM-3450)被记成
`issue_dependencies_blocked / skipped`。最后靠另建一张指派给 GM 的单(MEM-3482)解开。

### 1.1 过去 7 天 17 条 `reason='issue_dependencies_blocked'` 逐条分类

「当时 assignee」按 activity_log 的改派记录还原;「重新送达」= 之后同一 agent 在同一张单上有
completed 的唤醒。

| # | 时间 | 被叫醒 | 单 | 来源 / 唤醒原因 | 当时是 assignee? | blocker | 重新送达 | 判定 |
|---|---|---|---|---|---|---|---|---|
| 1 | 12-07 10:29 | engineer-everlitpets | MEM-3087 | automation / children_completed | 是 | MEM-3189 | 10:37 | 推迟正确 |
| 2 | 12-07 11:37 | GM | MEM-3195 | assignment / 建单指派 | 是(11:42 才改派) | MEM-3194 | 11:39 blockers_resolved | 推迟正确 |
| 3 | 12-08 09:21 | qa | MEM-3243 | assignment / 建单指派 | 是 | MEM-3241 | 12-09 09:03 blockers_resolved | 推迟正确 |
| 4 | 12-08 09:43 | qa | MEM-3210 | automation / children_completed | 是 | MEM-3211 | 11:38 blockers_resolved | 推迟正确 |
| 5 | 12-08 11:01 | qa | MEM-3258 | automation / children_completed | 是 | MEM-3261 | 11:38 | 推迟正确 |
| 6 | 12-08 12:39 | content-jinianbao | MEM-3163 | automation / 确认卡被接受 | 是 | MEM-3115(cancelled) | 同分钟 status_changed | 推迟正确(见 §6 非目标) |
| 7 | 12-08 22:57 | Eng-Mono | PHY-584 | automation / **issue_unblock_requested** | **否**(单无 assignee,Eng-Mono 是 unblock owner) | PHY-588 | **无** | **丢失** |
| 8 | 12-09 09:03 | content-getmemorial | MEM-2543 | automation / children_completed | 是 | MEM-3314 | 09:11 | 推迟正确 |
| 9 | 12-09 12:11 | engineer-everlitpets | MEM-3328 | automation / children_completed | 是 | MEM-3333 | 12:26 | 推迟正确 |
| 10 | 12-10 10:17 | growth-getmemorial | MEM-3362 | automation / children_completed | 是 | MEM-3366 | 10:18 | 推迟正确 |
| 11 | 12-10 11:44 | release-engineer | MEM-3370 | assignment / 建单指派 | 是 | MEM-3334 | 12:28 blockers_resolved | 推迟正确 |
| 12 | 12-11 00:04 | content-getmemorial | MEM-3390 | assignment / 建单指派 | 是 | MEM-3389 | 00:08 blockers_resolved | 推迟正确 |
| 13 | 12-12 05:36 | engineer-everlitpets | MEM-3418 | automation / children_completed | 是 | MEM-3430 | 06:04 | 推迟正确 |
| 14 | 12-12 09:01 | engineer-everlitpets | MEM-3195 | automation / children_completed | 是 | MEM-3444 | 09:06 | 推迟正确 |
| 15 | 12-13 11:35 | GM | MEM-3479 | assignment / 建单指派 | 是(11:38 才改派) | MEM-3478 | 11:36 blockers_resolved | 推迟正确 |
| 16 | 12-13 15:56 | GM | MEM-3450 | **on_demand / 人工(board)** | **否** | MEM-3454 | **无** | 丢失,但不是依赖闸门独有(见 1.2) |
| 17 | 12-13 15:59 | engineer-everlitpets | MEM-3450 | automation / children_completed | 是 | MEM-3483 | 16:06 | 推迟正确 |

全量历史里被依赖闸门吞掉的 unblock-owner 唤醒还有 PHY-456(11-28,同样是单无 assignee)。

### 1.2 对「点名 / 人工唤醒 / 非 assignee 审批人」猜测的核对

- **点名(mention)根本没走到这个闸门。** QA 12:01 那条评论没有给 GM 生成任何 wakeup 行。
  上游 #14577(2026-09-29,10-14 随 `1597b50ad` 同步进 fork)把 mention 改成「只是上下文,不唤醒」:
  `findMentionedAgents` 已无调用方。近 7 天 64 个 agent 点名里,46 个点的是非 assignee,
  **46 个全部**在 24 小时内没在那张单上叫醒被点名者。这是工作流依赖了一个平台已经删掉的行为,
  不是依赖闸门的 bug。
- **人工唤醒非 assignee:** 就算依赖闸门放行,认领时 `decideQueuedRunStaleness` 的
  ownership 检查(`modules/run-dispatch/domain/policy.ts` `decideIssueOwnership`)也会以
  `issue_assignee_changed` 取消它。上游的设计是「每张单一个 owner;要别人出手就指派、开子单或发
  显式 review/解阻请求」。所以第 16 条不是依赖闸门单独造成的,单独放过依赖闸门修不好它。
- **真正的类别:** 依赖闸门(以及认领时的 ownership 闸门)只认识 assignee。依赖解除后的补发
  (`issue_blockers_resolved`,`services/issues.ts` `listWakeableBlockedDependents`)只发给
  assignee。于是**平台自己点名「要你来解阻」的人**——`issue.unblockDescriptor.owner.agentId`
  (上游 #10112「Route blocked transitions to explicit unblock owners」)——在单子被依赖挡住时:
  入队被跳过、认领被取消、ownership 被判「已改派」,而且路由已经把 `blockedOwnerNotifiedAt`
  记成送达,永远不会再发。第 7 条和 PHY-456 就是这一类。它也正是 MEM-3450 这种死锁的形状:
  blocker 在等一个非 assignee 出手,而这个人只有平台点名才能被叫醒。

## 2. 不变量

> **依赖未解只推迟「依赖解除后平台会重新叫醒的人」(当前 assignee)的唤醒;单子点名的解阻人,
> 在依赖未解期间也必须叫得醒、跑得起来。**

## 3. 破坏路径(触发方式 × 时机)

| # | 路径 | 现状 | 期望 |
|---|---|---|---|
| P1 | 入队:unblock owner ≠ assignee,依赖未解 | skipped / issue_dependencies_blocked | 放行,带 `dependencyBlockedInteraction` 上下文 |
| P2 | 入队:unblock owner,单无 assignee,依赖未解 | skipped | 放行 |
| P3 | 认领:已排队的 unblock owner 运行,依赖未解(入队后才加的 blocker、或入队放行后立即认领) | cancelled / issue_dependencies_blocked | 放行 |
| P4 | 认领:unblock owner ≠ assignee 的 ownership 检查 | cancelled / issue_assignee_changed | 放行 |
| P5 | 到期重试:unblock owner 的 scheduled retry,依赖未解 / 非 assignee | 被抑制 | 放行 |
| P6 | 认领前 descriptor 改成别人、或单离开 blocked(descriptor 被清空) | — | 按认领时的当前行判,不再算点名 → 照旧取消 |
| **必须保持** | | | |
| K1 | assignee 自己的非交互唤醒(含 assignee 同时是 unblock owner) | skipped | 仍 skipped(blockers_resolved 会补发) |
| K2 | 既不是 assignee 也不是 unblock owner 的 agent | skipped / 取消 | 不变 |
| K3 | owner 是 `"board"` 或 `{userId}` | — | 不算任何 agent |
| K4 | 单状态不是 `blocked`(descriptor 理论上残留) | — | 不算点名 |
| K5 | descriptor 为 null / 形状不对(jsonb 来自旧数据) | — | 不算点名,不抛错 |

## 4. 谁已经知道这件事

- 「谁被点名解阻」:`issues.unblock_descriptor`(当前行)。路由在进出 blocked 时维护它,离开
  blocked 时清空(`services/issues.ts` 更新逻辑)。
- 「谁会被补发」:`listWakeableBlockedDependents` 只取 `assigneeAgentId`。
- 不新增任何状态;不看 wake 的 reason / payload / contextSnapshot,只看当前 issue 行和 run 的 agentId。

## 5. 定层

一个纯函数 `isNamedUnblocker({ agentId, issueStatus, issueAssigneeAgentId, unblockDescriptor })`
放在 `server/src/modules/run-dispatch/domain/`(三个闸门都已依赖这个模块)。各闸门只做「读当前行 →
调它」:

1. `services/heartbeat/queue.ts` 入队依赖闸门:放行并写入 bounded-interaction 上下文。
2. `services/heartbeat/queue.ts` 认领时依赖复查(`claimQueuedRun`)。
3. `modules/run-dispatch/domain/policy.ts` `decideIssueOwnership`:新增 `isNamedUnblocker` 事实,
   queued 过期检查与到期重试闸门共用;到期重试的依赖检查同样豁免。
4. `modules/run-dispatch/adapters/postgres.ts` 两个 facts loader 读 `unblockDescriptor` 并算出该事实。

## 6. 非目标(以及为什么)

- **恢复 mention 唤醒**:上游刻意删除(两个 agent 同时动一张单、原生 staging 被拒)。工作流应改用
  unblock owner、指派审批子单(David 这次的做法)或 execution-policy review。改 MEM 宪法 §14.1 属授权类,交 David。
- **人工唤醒非 owner 直接开跑**:同上,与上游 ownership 设计冲突;本 PR 之后,人工路径是把
  被点名者设为 unblock owner。
- **单已在 blocked 时改 unblock owner 不会重发通知**(只在进入 blocked 时发)、
  **wake 被跳过仍记 `blockedOwnerNotifiedAt`**(上游 `7bd424d50` 加了失败回调,fork 未同步):
  相邻缺口,单独开单。
- **cancelled blocker 永不触发 blockers_resolved**(第 6 条):上游设计,另有诊断文案。
- 上游 master 领先 fork 4193 个提交,上游在同一闸门另加了 monitor / blocker-stall / 交互答复例外;不在本 PR 同步。

## 7. 信任的输入

| 输入 | 来源 | 谁能改写 | 用法 |
|---|---|---|---|
| `issues.status` | 入队:同一事务读的当前行;认领:认领时重读 | issue 更新路由 | 必须是 `blocked` |
| `issues.assignee_agent_id` | 同上 | 指派 / 改派 | 等于 run agent 时不算点名 |
| `issues.unblock_descriptor` | 同上 | 能 PATCH 这张单的人 / agent | owner.agentId 必须等于 run agent |
| `heartbeat_runs.agent_id` / 唤醒目标 agentId | 服务器生成 | — | 比对对象 |
| wake 的 reason / payload / contextSnapshot | **不读** | 调用方 | — |

能写 `unblock_descriptor` 的人本来就能改 assignee,这个例外没有给任何调用方新增能力。
