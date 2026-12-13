# 依赖阻塞期间叫得醒「点名的解阻人」· plan

spec:`docs/plans/2026-12-13-named-unblocker-wake-spec.md`。本机跑着生产 Paperclip:只跑改到的测试文件,
`nice -n 19`,vitest `--maxWorkers=1`,跑完 `pgrep -fl vitest` 按精确 PID 清残留。

## T1 纯函数 + 单测(先红)
- 新文件 `server/src/modules/run-dispatch/domain/named-unblocker.ts`:`isNamedUnblocker(input)`。
- 新测试 `server/src/modules/run-dispatch/domain/named-unblocker.test.ts`,parametrize spec §3 的
  P1/P2(true)与 K1/K2/K3/K4/K5(false)。先放一个恒返回 false 的空壳,看见 true 那几条红。
- 从 `modules/run-dispatch/index.ts` 导出。

## T2 policy 事实(先红)
- `policy.test.ts` 加:
  - queued 过期:非 assignee + `isNamedUnblocker: true` → 不 stale(P4);`false` → `issue_assignee_changed`(K2)。
  - 到期重试:非 assignee + 依赖未解 + `isNamedUnblocker: true` → allowed(P5);assignee + 依赖未解 → 仍
    `issue_dependencies_blocked`(K1)。
- 实现:`OwnershipFacts`、`QueuedRunFacts`、`ScheduledRetryFacts` 加 `isNamedUnblocker?: boolean`;
  `decideIssueOwnership` 认它;`decideScheduledRetryGate` 依赖检查豁免它。

## T3 facts loader
- `adapters/postgres.ts` `loadGateFacts` 与 `loadStalenessFacts` 的 issue 查询加 `unblockDescriptor`,
  用 T1 算 `isNamedUnblocker`(认领时的当前行,覆盖 P6)。

## T4 heartbeat 两个闸门(先红,embedded Postgres 集成测试)
- `heartbeat-dependency-scheduling.test.ts` 加两条,parametrize「另有 assignee / 无 assignee」:
  - 入队:unblock owner 的 `issue_unblock_requested` 唤醒 → 产生 run 并 succeeded,上下文带
    `dependencyBlockedInteraction` 与 blocker id;同一张单 assignee 的 `issue_assigned` 仍 skipped;
    第三个未点名 agent 仍 skipped(P1/P2/K1/K2)。
  - 认领:预先插入 unblock owner 的 queued run,`resumeQueuedRuns()` → succeeded(P3/P4);
    同样的 run 但 descriptor 已指向别人 → cancelled(P6)。
- 实现:`queue.ts` 入队 issue 查询加 `unblockDescriptor`,`blockedInteractionWake` 认 T1;
  `claimQueuedRun` 依赖复查读当前 issue 行认 T1。

## T5 验证
- 只跑:T1/T2 两个 domain 测试、`routable-blocked.test.ts`、`heartbeat-dependency-scheduling.test.ts`、
  `run-dispatch/adapters/postgres.test.ts`(loader 改了)。
- `server` 包 typecheck(nice)。
- 变异:逐个删掉 T1 的每个条件、T2 的两处豁免、T4 的两处闸门例外,各自确认有测试变红;用 `cp` 备份还原。

## T6 提交与 PR
- 按文件名 add,不提交 `pnpm-lock.yaml`;commit 不加 Co-Authored-By。
- push `fork fix/blocked-dependency-wake`,PR 开到 `qwlong/paperclip` `master`(与 #57 相同)。
- PR 正文:不变量、17 条分类、测试清单、信任输入表、非目标。

## 自审
- 覆盖 spec:P1/P2→T4 入队;P3→T4 认领;P4→T2+T4;P5→T2;P6→T4;K1–K5→T1+T2+T4。✓
- 接口一致:四处都只调 `isNamedUnblocker`,参数名与 issue 列名一致。✓
- Review focus:入队放行后不要绕过其他闸门(pause hold、预算、执行锁 defer 仍按原顺序生效)。
