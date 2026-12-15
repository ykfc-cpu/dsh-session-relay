# Changelog

## 0.1.5 — 2026-12-15

- 修复「接力模型」一直停在「正在读取宿主模型列表…」：Cordis 在未注入 `llm` 时读取 `ctx.llm` 会直接抛错，目录缓存因此永远没有结果。改为通过不抛错的 `ctx.get('llm')` 解析，并声明 `llm` 依赖。
- 目录读取失败或单个提供方超时（8 秒）时把失败写回状态，弹窗立即显示具体原因，不再无限加载；已有名单在失败时保持不变。
- 删除随包预置的 `xingchi/gpt-6.1-sol`、`gpt-6.1-sol`、`xingchi/gpt-6.3-astra` 三个默认模型，也不再限定默认服务商。默认名单为空，勾选后才会发起接力，列表里不会出现「已选但不在当前列表」的旧默认项。
- 宿主提供方变化时保留上一份目录并后台刷新，避免弹窗短暂回到加载态。
- 测试增至 127 项，覆盖未注入 `llm` 的降级、目录全部失败、空默认名单等回归场景。

## 0.1.4 — 2026-12-15

- 「接力模型」改为读取 DSH 宿主的全部提供方与模型，按提供方分组勾选；支持搜索、全选和清空，不再需要手输模型 ID。
- 勾选名单整体保存（`setModels`）。勾选即生效，不再受默认服务商范围限制；`xingchi/gpt-6.3-astra` 仍只匹配 `magpie-responses`。取消全部勾选后停止发起新接力。
- 模型目录每 15 秒刷新一次，宿主提供方变化时自动失效；目录读取失败不影响已有名单、状态接口和接力流程。
- 状态接口新增 `catalog`、`catalogProviders`、`catalogReady` 和 `catalogError`；`session_relay_models` 工具新增 `set`，`list` 同时返回宿主模型目录。

## 0.1.3 — 2026-12-14

- Align development dependencies with DSH `0.3.0-rc.2`.
- Mark DSH-hosted runtime packages as optional peers so plugin installs reuse the host copies instead of fetching a private duplicate.
- Verify installed-package peer resolution through the DSH runtime loader.

## 0.1.2 — 2026-12-14

- 在输入框下方点「接力模型」，输入完整模型 ID 或从已打开的会话中选取模型。支持移除和立即撤销。
- 名单自动保存，重启后仍有效。清空名单会停止发起新接力，已完成的交接仍可访问。原有服务商限制继续生效。
- 支持通过 `session_relay_models` 工具列出、添加和移除接力模型。操作只影响共用这份设置的接力会话，DSH 全局模型保持不变。

## 0.1.1 — 2026-12-13

- 接入 `magpie-responses` 下的 GPT-6.3 Astra 主会话，保留 GPT-6.1 Sol 支持和原有 85 / 90 / 100 次阈值。
- 使用桌面宿主提供的通信库和模型库，修复接力状态接口返回 404 的问题。
- 增加模型匹配、交接和消息去重测试，记录插件加载、首次保存及交接完成日志。
- 正式包沿用 `dsh-session-relay`。若自定义了模型名单，请手动追加 `xingchi/gpt-6.3-astra`。切换前先停用本机链接版。

## 0.1.0 — 2026-11-27

Initial GitHub distribution of the repaired DSH session relay plugin.

- Prepare a persisted handoff at 85 model attempts and roll over after 90 attempts.
- Handle explicit `session_turn_limit_exceeded` failures before the local threshold.
- Preserve requested rollover across persistence failures and reloads; prevent stale error reports from overwriting newer handoffs.
- Wait for idle state, owned jobs and subagents before creating a unique successor.
- Preserve workspace membership, effective working directory, pending input attachments and eligible goal budgets.
- Show a compact composer status bar, retry control and successor navigation using DSH RPC.
- Scope session identity headers to the configured default provider, model and exact gateway route.
- Include 113 regression tests in the source repository. Runtime modules are identical to the repaired local plugin; distribution adds metadata and portable documentation.

Supplier-side counter reset and full desktop navigation remain environment-dependent and are not claimed as verified.
