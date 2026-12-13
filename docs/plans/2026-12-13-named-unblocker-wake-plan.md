# 依赖阻塞期间叫得醒「点名的解阻人」· plan(v2)

spec:`docs/plans/2026-12-13-named-unblocker-wake-spec.md`。本机跑着生产 Paperclip:只跑改到的测试文件,
`nice -n 19`,vitest `--maxWorkers=1`,跑完 `pgrep -fl vitest` 按精确 PID 清残留。
v1 已在 PR #58 的第一个提交里;v2 在同一分支上改,不另开 PR。

## T1 纯函数 + 单测(先红)
- `named-unblocker.ts` 改名为 `server/src/modules/run-dispatch/domain/unblock-request.ts`:
  `admitUnblockRequest`、`holdsUnblockRequest`(spec §5)。测试 `unblock-request.test.ts` parametrize
  P1/P2/P7 与 K1–K5。先放返回 null/false 的空壳,看见该红的那几条红。
- `modules/run-dispatch/index.ts` 导出两者,不再导出 `isNamedUnblocker`。

## T2 policy 事实(先红)
- `isNamedUnblocker` 事实改名 `holdsUnblockRequest`。
- `policy.test.ts`:
  - 归属:持有 → 不 stale / 不 reassigned(P4);不持有的被点名者 → 仍 `issue_assignee_changed`(K2)。
  - 到期重试依赖:持有 → allowed(P5);assignee → 仍 `issue_dependencies_blocked`(K1)。
  - `native_safe_replacement`:持有也**不**豁免(P6 明确排除);另在 `native-safe-replacement.test.ts`
    钉住「被点名解阻人的原生 run 崩溃不排替换」。

## T3 facts loader
- `adapters/postgres.ts` 两个 loader 读 `unblockDescriptor`、`blockedTransitionAt`,用上下文里的
  `unblockRequest` 调 `holdsUnblockRequest`。

## T4 heartbeat 两个闸门(先红,embedded Postgres)
- `heartbeat-dependency-scheduling.test.ts`:
  - 入队:平台解阻请求 → succeeded,上下文 `unblockRequest = { issueId, blockedTransitionAt, action }`,
    没有 `dependencyBlockedInteraction`;被点名者以 agent 身份经 API 形状伪造的同名唤醒、它的 timer 唤醒、
    旁观者、assignee 全部 skipped(P1/P2/K1/K2/K3);调用方自带的 `unblockRequest` 被丢弃(K5)。
  - 认领:持有范围的排队 run → succeeded(P3/P4);没有范围的被点名者 run、descriptor 改指别人、
    blocked 换了一段 → cancelled(K2/P7);无依赖的单上,没有范围的被点名者 run 仍以 `issue_assignee_changed`
    取消,持有范围的照跑(P4 / review 第 4 条)。
- 实现:`queue.ts` 入队与认领两处。

## T5 提示词(先红)
- `adapter-utils/src/server-utils.test.ts`:带 `unblockRequest` 的 wake 渲染解阻范围与 action,
  不出现「respond or triage the human comment」。
- `server-utils.ts` 加 `unblockRequest` 字段与渲染;`run-preparation.ts` 从上下文传入。

## T6 验证
- 只跑改到的测试文件 + `routable-blocked.test.ts`、`issue-dependency-wakeups-routes.test.ts`、
  `heartbeat-issue-liveness-escalation.test.ts`、`heartbeat-process-recovery.test.ts`。
- 变异:T1 每个条件、T2 每处豁免、T4 入队删除调用方范围 / 发起人检查 / 两处闸门、T5 渲染;`cp` 备份还原。

## T7 提交
- 按文件名 add,不提交 `pnpm-lock.yaml`;commit 不加 Co-Authored-By;push 后等 CI 全绿;更新 PR 正文。

## 自审
- 覆盖 spec:P1/P2/K5→T4 入队;P3/P4/P7/K2→T4 认领 + T2;P5/P6→T2;K1/K3/K4→T1+T4;提示词→T5。✓
- 接口一致:入队只调 `admitUnblockRequest`,其余三处只调 `holdsUnblockRequest`;范围字段名全程 `unblockRequest`。✓
- Review focus:入队放行后其余闸门(pause hold、预算、执行锁 defer)顺序不变;native 替换的执行锁检查不豁免。
