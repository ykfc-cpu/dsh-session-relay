# Distribution verification

## 0.1.5 — 2026-12-15

在 Node.js 22.23.2 上通过 127 项回归测试，无失败、跳过或取消。新增覆盖：未注入 `llm` 时 Cordis 的 `ctx.llm` 读取会抛错，插件必须改用 `ctx.get('llm')` 并把失败写回状态；目录全部读取失败时 `catalogReady` 仍转为 true 并带出原因；默认名单为空且不预置任何模型；弹窗在未就绪时显示加载中、失败后显示错误而不是持续加载。

已确认问题根因是 `lib/relay.js` 的 `llmRuntime()` 直接读取 `ctx.llm`：Cordis 的代理在 `inject` 未声明该服务时会抛 `cannot get property "llm" without inject`，而失败分支没有写回 `catalogState`，导致 `catalogReady` 永远为 false。修复同时把 `llm` 加入 `inject`。

目录接口仍以宿主的 `llm.listProviders()` / `llm.listModels()` 为契约，测试使用替身；本版本未在桌面窗口中人工点击弹窗核对。单个提供方失败不再影响其他提供方。

另在真实 Cordis `Context` 中按宿主方式注册 `llm` 服务并加载整个插件，确认 `ctx.get('llm')` 能取到服务、目录投影出两个提供方的模型、`catalogReady` 为 true，且默认名单为空。`test/gateway.integration.cjs` 仍然通过。

## 0.1.4 — 2026-12-15

在 Node.js 22.23.2 上通过 123 项回归测试和语法检查。新增覆盖宿主模型目录投影、按提供方分组、`setModels` 整体保存与校验、跨提供方匹配、清空名单后停止接力、重载持久化，单个提供方目录读取失败时的降级，以及模型弹窗按目录渲染勾选框并整体提交。

模型目录来自宿主的 `llm.listProviders()` / `llm.listModels()`，测试使用替身验证接口契约；尚未在本机桌面窗口中实际打开勾选弹窗核对布局，也未验证其他电脑上的模型目录。目录读取失败时保留已有名单和接力状态。

## 0.1.3 — 2026-12-14

在 DSH 0.3.0-rc.2 桌面运行时通过 118 项测试和内存网关集成测试。开发依赖与宿主保持一致。另用仅含生产依赖的安装包验证，DSH runtime loader 将两个 optional peer 解析到宿主，安装目录不包含这两份核心包。未进行真实网关认证或其他电脑的桌面导航验收。

## 0.1.2 — 2026-12-14

在 DSH 0.3.0-rc.1 桌面运行时通过 118 项测试和内存网关集成测试。新增验证覆盖模型增删、清空名单、重载恢复、并发写入、保存失败与工具和客户端接口的一致性。

本机已确认输入框下方的插件入口已注册，且可通过工具读取原有名单。未在桌面窗口中实际点击模型管理弹窗，未验证其他电脑上的界面显示。

## 0.1.1 — 2026-12-13

正式包源码在 Node.js 24.21.0 上运行 116 项回归测试，全部通过，无跳过或取消。新增覆盖 6.3 模型匹配、自定义名单、接力时继承模型和推理强度，以及待转交消息去重。

DSH 0.3.0-rc.1 桌面运行时的内存网关集成测试通过，检查了宿主依赖解析、状态请求、控制命令、权限、取消和释放。该测试未覆盖其他电脑上的安装、真实网络认证和桌面自动跳转。

## 0.1.0

Date: 2026-11-27 (Asia/Shanghai).

## Existing repair evidence

The repaired local plugin completed 113 regression tests: 113 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo, exit code 0, using DSH's Node 24.21.0. Coverage includes the early `session_turn_limit_exceeded` fallback, persisted rollover intent, reload recovery, initial write failure and stale error protection, plus the existing handoff, identity, workspace, RPC and navigation tests.

A previous installed-runtime integration completed with:

```text
PASS real installed Gateway/Connection: discovery, named args, owner fence, cancellation, carrier envelope, disposal
```

This exercised real Cordis/Gateway/Connection services in memory, not real HTTP authentication or full desktop navigation.

## Distribution changes

Runtime `lib/*.js` modules and `cordis.patch.yml` are copied byte-for-byte from the repaired local plugin. The distribution adds package metadata, original SVG artwork, English/Chinese titles and portable installation documentation. A test fixture's example user directory is anonymized in both its input and assertions. Local screenshots, diagnosis scripts, conversation identifiers, private verification history, machine state and credentials are excluded.

The source repository includes tests and its lockfile. The npm-format tarball is restricted by the manifest's `files` list to runtime modules, bundle patch, locale metadata, icon and public documentation. It has no install or build lifecycle scripts.

## Remaining environment checks

- Another computer still needs its own DSH plugin-manager installation and activation check.
- Rendered metadata/icon and compact status-bar placement require visual inspection in that computer's DSH client.
- Natural rollover desktop navigation, re-enable control and supplier-side counter reset have not received complete end-to-end acceptance.
- Exact provider/model and gateway-route matching is deliberate. A different gateway needs an explicit `identityBaseURL`; a new session does not reset account or global quotas.

No target-machine installation or supplier-side success is implied by local tests or by publishing this repository.
