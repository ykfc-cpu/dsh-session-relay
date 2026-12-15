# DSH 自动会话接力

在长任务接近模型的单会话轮数上限时保存交接记录，创建真正的新 DSH Session，继续尚未完成且已获授权的工作。使用 DSH 公共插件接口，不修改 DSH 安装包。

## 管理接力模型

在输入框下方点击「接力模型」，插件会读取 DSH 宿主的全部提供方和模型，按提供方分组列出并勾选。支持搜索模型或提供方，也可一键全选、清空。勾选变化立即保存，对共用该插件的会话生效。名单为空时不再发起新接力，已经完成的交接仍可访问。DSH 全局模型不变。

勾选名单整体生效，不再要求模型属于默认服务商范围；`xingchi/gpt-6.3-astra` 仍只匹配 `magpie-responses`，以沿用宿主原生请求标识。模型目录每 15 秒刷新，宿主增减提供方后会自动更新；单个提供方读取失败不影响其他提供方，全部读取失败时弹窗会直接显示原因而不是一直停在「正在读取宿主模型列表…」。

随包配置不再预置任何模型：首次安装时名单为空，需要自己勾选。这样列表里不会出现宿主并未提供的旧默认模型；勾选前不会自动发起接力。

也可以直接对 DSH 说「列出可接力的模型」或「只让 GPT-6.3 Astra 参与接力」。插件提供 `session_relay_models` 工具，支持 `list`、`set`、`add` 和 `remove`；`list` 会同时返回宿主模型目录。

升级后请完全退出并重新启动 DSH：客户端界面会随页面刷新，但宿主端的模型目录由主进程加载，只刷新页面可能仍显示旧状态。

## 安装或升级至 0.1.5

正式包沿用 0.1.0 的包名 `dsh-session-relay`。如果正在使用本机链接版 `@local/dsh-session-relay`，切换前请先停用链接版。两版共用交接记录和开关，请勿同时启用。旧版安装包仍可在 [0.1.0 发布页](https://github.com/ykfc-cpu/dsh-session-relay/releases/tag/v0.1.0) 获取。

可从 [0.1.5 发布页](https://github.com/ykfc-cpu/dsh-session-relay/releases/tag/v0.1.5) 获取安装包和 `SHA256SUMS` 校验清单。安装包地址如下。

```text
https://github.com/ykfc-cpu/dsh-session-relay/releases/download/v0.1.5/dsh-session-relay-0.1.5.tgz
```

在目标电脑的 DSH 对话中发送：

```text
请检查自动会话接力的已安装版本，使用 plugin_manager 安装或升级并启用以下正式版，避免与本机链接版同时启用。
https://github.com/ykfc-cpu/dsh-session-relay/releases/download/v0.1.5/dsh-session-relay-0.1.5.tgz
安装后检查 application、warnings 以及插件是否 active；不要把仅下载成功当成启用成功。
```

也可在 DSH 插件管理的安装入口使用上述地址。若目标版本不提供地址输入，使用上面的对话方式。管理器会解析依赖，无需在配置目录手动安装，也无需提供本仓库所有者的 GitHub 令牌。离线传输时请先核对安装包的 SHA-256 校验值，再请 DSH 的 `plugin_manager` 使用安装包的绝对路径。解析依赖时可能仍需联网。

源码固定版本地址：

```text
https://github.com/ykfc-cpu/dsh-session-relay.git#v0.1.5
```

固定发布包优先于默认分支，便于复现和核对校验和。安装会影响目标电脑当前 DSH profile 中的会话。若已安装同名包，请先在插件管理中核实版本；升级使用管理器，保留需要的交接记录和设置。不要重复安装或直接改 profile 文件。

## 适用环境与配置

- 模型库和通信库仍须由 DSH 宿主提供。optional peer 仅用于避免包管理器自动安装它们。开发测试使用 `0.3.0-rc.2`。链接运行请在独立目录执行 `pnpm install --prod --frozen-lockfile --ignore-scripts`，完整开发安装只用于测试。桌面集成测试使用 `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --expose-internals test/gateway.integration.cjs`，可设置 `DSH_PLUGIN_PACKAGE_ROOT` 指向试装后的插件根目录。
- Node.js 需要 22.19.0 或更高版本。插件没有安装脚本或编译步骤。
- 随包不再预置模型名单，勾选前不发起接力。后继会话继承原会话的模型和推理强度。
- 桌面配置中的 `config` 会整体覆盖随包配置。首次编辑前使用配置中的 `models`，通过界面勾选或工具改写后优先使用保存的名单，且不再受 `providers` 范围限制。`xingchi/gpt-6.3-astra` 仅匹配 `magpie-responses`，沿用宿主原生请求标识。
- 默认在第 85 次模型尝试后准备交接，第 90 次之后拦截下一次请求，硬上限配置为 100。成功、失败和取消的尝试均计数；人类消息与工具调用不计数。
- 配置来自随包的 [cordis.patch.yml](./cordis.patch.yml)，必须满足 `prepareAt < rolloverAt < hardLimit`。通过目标 DSH 支持的插件配置方式修改；修改本机克隆的文件不会改变另一台电脑已安装的发布包。

### 请求身份头的范围

普通请求的请求头钩子仅匹配 `magpie-responses / xingchi/gpt-6.1-sol`，并精确匹配以下默认网关地址：

```text
http://127.0.0.1:8787/bili/http://127.0.0.1:3425/v1
```

其他电脑使用不同地址时，需要把 `identityBaseURL` 配置为其真实 base URL；无需沿用上述端口或部署结构。`identityHeaders: false` 可关闭此钩子。它将 `session_id`、`x-session-id`、`x-client-request-id` 对齐到 DSH Session ID，覆盖已有同类固定身份头，保留认证头；辅助模型请求不受影响。调整 `providers` / `models` 不会同时扩大此身份头钩子的固定 provider/model 范围。

## 接力流程

- 上游明确返回 `session_turn_limit_exceeded` 时，可绕过本地 85 / 90 次门槛，保存接力意图并结束原请求重试。普通限流、断网、上下文长度或配额错误不触发这项兜底。
- 等旧会话空闲、所属后台任务及子代理结束后才创建后继。等待状态和已请求接力后的错误状态会跨插件重载保留；首次落盘失败时，当前进程仍拦截旧请求。
- 传递原始人类要求、最新更正、近期验证证据、待处理消息和附件、有效目录、模型及推理强度、代理和权限预设。后继继承来源工作区；不根据路径猜测分组，也不覆盖后来的手动分组或目录调整。
- 仅将仍 active 且 armed 的目标及剩余自动轮数预算转交；已完成或暂停的工作不为切换而唤醒。旧 MCP 令牌、草案/source token、job 和子代理所有权不跨会话。
- 查看来源会话时可自动打开新后继；查看其他会话或面板时保持原视图。首次加载发现的历史接力只提供手动入口。后续发给旧会话的消息按原消息 ID 去重转交。

客户端加载后，输入框下方有紧凑状态栏，显示自动接力开关、次数和阶段。错误时保留重试入口；有成功交接时可打开后继。若安装后未显示，请先检查插件管理中的客户端错误，再刷新原 DSH 页面；无需为此另开 Web 服务。

## 持久数据与边界

数据默认位于用户主目录的 `.dsh/session-relay/`。`settings.json` 保存开关和编辑后的接力模型名单。各来源会话的 JSON 和 Markdown 保存恢复信息。**JSON 可能含原始消息、附件信息和本机路径，请勿公开上传。** Markdown 和交接提示进行可见凭据脱敏及长度限制，但不能代替人工检查。

交接摘要总预算为 60,000 个 UTF-16 字符，长历史会摘录，并非完整无损记忆。精确规格应保存在工作文件中。自定义权限组合可能使接力安全停止；接力不扩大权限，也不替代外部操作确认。

创建新 DSH Session 不保证供应商重置“100 轮”计数；其结果取决于网关和供应商协议。账号、套餐或全局额度限制不会因新会话解除。供应商端连续超限恢复和桌面自然触发导航仍需目标环境实测。

## 开发与验证

```bash
pnpm install --frozen-lockfile --ignore-scripts
node --test test/*.test.mjs
```

Git 仓库包含测试；安装用发布包只包含运行所需文件和文档。发布前测试、打包检查和验证边界见 [VERIFICATION.md](./VERIFICATION.md)。真实已安装 Gateway 集成测试位于 [test/gateway.integration.cjs](./test/gateway.integration.cjs)，须使用 DSH Electron Node 模式及其运行时依赖；它不代表真实网络认证和桌面导航验收。

本仓库未授予通用开源许可（`UNLICENSED`）；发布主要供作者在其他电脑安装使用。
