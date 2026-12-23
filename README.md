# coil-core

[![CI](https://github.com/mothieras/coil-core/actions/workflows/ci.yml/badge.svg)](https://github.com/mothieras/coil-core/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

可嵌入的本地优先 coding agent 引擎，提供模型与工具循环、MCP、并发子代理、运行取消、会话持久化与报告。核心位于 `src/core/`，不依赖 UI；仓库附带的 Ink/React TUI 是它的一个客户端。

## 快速开始

需要 Node.js 22.19 或更高版本，以及 pnpm 11.0.9。在仓库目录执行：

```bash
pnpm install
pnpm build
pnpm exec tsx examples/headless-agent.ts --scripted hello
pnpm exec tsx examples/custom-tool.ts
pnpm exec tsx examples/cancel-run.ts
pnpm exec tsx examples/recover-session.ts
```

这些示例通过包的公共导出消费构建产物，使用临时 workspace，无需模型配置或凭据：

| 示例                                           | 预期结果                                                                                                               |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| [headless-agent](examples/headless-agent.ts)   | `--scripted hello` 输出 `本地演示已收到：hello`                                                                        |
| [custom-tool](examples/custom-tool.ts)         | 有效输入返回 `completed`，无效输入返回 `invalid_input` 且不执行 handler                                                |
| [cancel-run](examples/cancel-run.ts)           | 启动真实进程后取消，输出 `interrupted`、`aborted`、`confirmed`，检查进程已退出                                         |
| [recover-session](examples/recover-session.ts) | 在文件副作用发生、结果保存前终止真实进程；恢复后先阻止继续执行，核实文件并保存决定后才接受新消息，检查副作用只发生一次 |

运行 `pnpm dev` 启动 TUI。输入 `/login` 选择服务商、登录方式和模型，也可以用 `/login <provider>` 直接进入指定服务商的登录流程。可用的登录方式由 [pi-ai](https://github.com/earendil-works/pi/blob/main/packages/ai/README.md#auth) 提供，包括 API Key 和浏览器授权。输入密钥时会遮罩字符，按 Esc 可取消。

保存后即可在当前会话使用新模型。输入 `/ping` 可发出测试请求。配置按工作目录保存在 `~/.coil/state/auth/`，文件权限为 `0600`。在同一工作目录重启 TUI 时，优先使用已保存的登录配置。

也可以通过环境变量配置模型，供未保存登录配置的 TUI、headless 示例或嵌入式宿主使用：

```bash
cp .env.example .env
# 在 .env 中填写模型 ID 和对应 provider 的凭据
pnpm dev
```

环境变量方式默认使用 Anthropic。设置 `COIL_LLM_PROVIDER` 可选择已安装 pi-ai 的其他内置 provider，同时配置该 provider 的凭据和目录中的 `MODEL_ID`。使用 Anthropic 兼容网关时保留 `COIL_LLM_PROVIDER=anthropic`，设置 `ANTHROPIC_BASE_URL`、网关密钥和模型 ID。配置示例见 [.env.example](.env.example)。

## 嵌入应用

`SessionController` 管理会话、运行、异步结果和保存，适合需要取消或恢复能力的宿主。先构建，再通过包的公共导出使用：

```bash
pnpm build
```

```ts
import { SessionController } from "coil-core";

const controller = await SessionController.createNew({
  workspaceRoot: process.cwd(),
});

try {
  const turn = await controller.handleUserMessage("说明这个项目的入口和主要模块");
  console.log(turn.assistantMessage.content);

  while (controller.hasPendingAsyncWork()) {
    await controller.waitForAsyncWork();
    const wake = await controller.handleAutoWake("async_work_finished");
    if (wake) console.log(wake.assistantMessage.content);
  }
} finally {
  await controller.close();
}
```

示例使用 `.env` 中的模型配置。宿主也可注入 `provider` 和 `checkPermission`。headless 宿主负责调用 `handleAutoWake()`，TUI 已接入这一流程；core 合并并发唤醒请求，避免主代理重入。没有可交付结果或请求失效时，该方法返回 `undefined`。`hasPendingAsyncWork()` 同时包含活动工作和已完成但未消费的结果。

只需要模型与工具循环时，可直接使用 `Agent` 和 `agentLoop`，参见 [headless 示例](examples/headless-agent.ts)；去掉 `--scripted` 即使用真实模型。此入口的持久化与资源管理由宿主负责；需要按运行 ID 取消时，使用 `app.agentRuntime.run()` 和 `cancelRun()`，参见取消示例。

导入 `coil-core` 不会校验模型配置；注入 provider 可完全绕过默认模型配置。创建默认 provider 时才检查 `MODEL_ID`（兼容旧名 `ANTHROPIC_MODEL`），请求时由 pi-ai 检查凭据。

## 扩展工具与模型

- 用 `builtinTool()` 定义自定义工具，经 `app.toolRuntime.registerTool()` 注册。参数由 JSON Schema 校验；handler 返回 `{ status, output }` 形式的 `ToolExecutionResult`，不再返回字符串。参见 [自定义工具示例](examples/custom-tool.ts)。
- stdio MCP 工具以 `mcp__server__tool` 命名。headless 宿主可调用 `loadConfiguredMcpTools(workspaceRoot, options)`，将结果传入 controller 的 `toolProviderResults`。
- 注入实现 `Provider` 接口的对象即可替换模型后端。pi-ai 适配位于 `src/core/providers/`。

### 权限和项目 MCP

项目配置 `.coil/config/mcp.json` 可以随仓库分发。发现工具会启动本地进程，发生在模型调用工具之前。TUI 启动时展示路径、服务名、可执行文件、参数和环境变量名，需要输入 `y` 才启动。非交互环境跳过项目 MCP。切换会话时若已批准的配置发生变化，需重启重新审阅。使用 `pnpm dev --no-project-mcp` 或 `pnpm start --no-project-mcp` 可跳过读取和启动。

嵌入式宿主显式调用 loader 默认信任该工作区。可传 `{ projectMcp: false }` 禁用，或传 `approve(servers)` 在每次加载前检查本次解析出的配置。子进程默认只继承 `PATH`、`HOME`、`USER`、`TMPDIR`、`TEMP`、`TMP`、`SystemRoot`、`LANG`、`LC_ALL` 中存在的变量。宿主参数 `inheritEnv` 替换这个列表，空数组关闭继承。项目文件不能扩大继承列表，服务的显式 `env` 仍会传入并覆盖同名变量。stdio 按 UTF-8 增量解码，单行上限 4 MiB。

TUI 对 `bash` 和 `background_run` 使用相同拒绝和询问规则，长命令可换行滚动查看，默认拒绝。headless 需要宿主注入 `checkPermission` 才启用审批。文件工具检查已有路径的真实位置，拒绝悬空符号链接，写入时禁止跟随末端链接。父目录在检查和写入之间被并发替换的风险仍由宿主隔离。会话 ID 和报告文件名必须是单个安全路径段。

### 上下文与请求

压缩将首轮目标与约束、上次摘要放入摘要请求和压缩后的上下文，分别限 4,000 和 8,000 字符，超长时保留首尾。摘要请求限制在 80,000 字符内，完整转录以独占文件写入 `.coil/state/transcripts/`。空白、截断或未完成的摘要不会替换原消息。每次请求按活动模型的输出上限和估算的剩余窗口限制 `maxTokens`，包含重试与切换模型。字符估算只用于预算控制。pi-ai 返回错误和直接抛错均保留可取得的 HTTP 状态及退避头。

## 取消与关闭

`SessionController.cancelRun(id?)` 取消指定运行及其活动后代，省略 ID 时选择最近的主运行。父运行正常结束后，已启动的子代理和后台工作可以继续；`close()` 则停止整个会话所属的工作、关闭连接并保存。重复关闭复用同一个 Promise，清理或保存失败会返回错误。

`waitForAsyncWork({ shouldStop })` 允许宿主只停止等待，不取消任务。有结果可交付时，等待即可结束，无需等待其余工作全部完成。取消或关闭会抑制相关唤醒，保留的结果仍可通过 `controller.appContext.inbox.getResults()` 检查。

已结算结果的抑制变更在 `cancelRun()` 返回前提交。TUI 的 Ctrl+C 覆盖本次交互的初始运行和各次自动唤醒。命令超时可先返回未确认，进程组实际退出前仍保留执行占用。若关闭失败，TUI 保留错误并禁止新工作，再按 Ctrl+D 强制退出，退出码为 1，保存状态未确认。

TUI 操作：

| 操作                     | 按键                                                    |
| ------------------------ | ------------------------------------------------------- |
| 发送消息                 | Enter                                                   |
| 选择斜杠命令             | 输入 `/` 后用 ↑↓ 选择，Tab 补全，Enter 执行             |
| 浏览输入历史             | ↑↓，返回末尾恢复草稿                                    |
| 滚动对话历史             | 鼠标滚轮或触控板上下滑动，也可拖动右侧滚动条            |
| 滚动较长的输入或权限预览 | 将指针移到对应区域后滚动                                |
| 回到最新消息             | 点击 `↓ Latest`，或向下滚到底部                         |
| 加速滚动                 | 按住 Alt 滚动，每个滚轮事件移动五行                     |
| 键盘滚动（备用）         | PageUp / PageDown；Alt+PageUp / Alt+PageDown 滚动输入区 |
| 取消当前响应或工具执行   | Esc 或 Ctrl+C                                           |
| 取消运行及其异步工作     | Ctrl+C                                                  |
| 只停止等待异步结果       | 异步等待时按 Esc                                        |
| 清空输入草稿             | 空闲时 Ctrl+C                                           |
| 关闭会话                 | `/quit`、Ctrl+D，或空闲且输入为空时按 Ctrl+C            |
| 确认权限                 | ↑↓ 选择后按 Enter；也可用 y 允许一次、n / Esc 拒绝      |

TUI 使用独立的终端屏幕，顶部显示 `⊙ coil` 和工作目录，输入区固定在底部，对话在页面内滚动。退出后恢复进入前的终端内容。配色参考 pi 的默认主题，使用紫色强调和蓝灰色边界；ASCII 模式下图标显示为 `(o)`。

运行时可以编辑下一条消息的草稿，当前运行结束后按 Enter 发送；草稿不会自动排队或提交。多行粘贴保留换行，按 Enter 后才发送。向上翻阅历史时，新消息不会抢走阅读位置；翻到底部或点击 `↓ Latest` 后恢复自动跟随。滚动优先作用于指针所在区域，该区域滚到边界后的剩余滚动量传递给对话。详细会话信息使用 `/status` 查看。

取消不会回滚已经发生的副作用。无法确认进程或远端操作停止时，`cleanup.status` 为 `unconfirmed`，宿主不能将其视为已停止。单个 MCP 请求取消不会关闭其他调用共享的连接。进程清理已在 macOS arm64 / Node 24 和 [Linux CI / Node 22](https://github.com/mothieras/coil-core/actions/runs/42363374521) 中验证，范围限于引擎创建且留在受管进程组内的 shell 与后代；脱离进程组的进程、远端操作和 Windows 进程树清理不在已验证范围内。工具权限规则不提供操作系统沙箱隔离。

## 保存与恢复

TUI 中用 `/resume` 列出会话，使用 `/resume <序号或 ID>` 打开。headless 宿主使用 `SessionController.resume({ workspaceRoot, sessionId })`。运行状态、消息和报告保存在 workspace 的 `.coil/state/` 下，不应提交到版本库。

新会话保存主代理的工具白名单和是否需要权限回调。恢复时可传入 `leadAgent`，工具范围取保存范围与宿主限制的交集。需要权限回调时，请重新提供 `checkPermission` 或带有回调的主代理，否则拒绝工具执行。旧会话中未记录的策略仍由宿主重新提供。

恢复使用最后一个可信检查点。已保存但未交付的异步结果可继续消费，已确认加入主消息的结果不会重复应用。如果工具或异步工作可能已执行但没有可靠结果，恢复会阻止继续执行和自动唤醒；用 `/recover` 查看，再用 `/recover verify <id>` 记录核实，或用 `/recover discard <id>` 放弃追查。headless 宿主从 `getSnapshot().recovery` 读取待处理项，通过 `resolveRecovery(id, "verified" | "discarded")` 记录决定。需要重做时，在新消息中明确请求，并重新经过权限流程。

`resolveRecovery()` 只保存核实或放弃的决定，不会自动继续执行，也不会将历史未知结果改为成功。恢复演示会读取已知的本地标记文件完成核实；真实宿主需检查相应文件或外部系统后再记录决定。

检查点写入失败后，当前 controller 停止继续执行；`flush()` 可重试保留的写入，随后重新打开会话核对结果。`events.jsonl` 的可信检查点及其引用的私有上下文槽位是恢复依据，`snapshot.json` 和 `lead-messages.json` 是派生视图。旧版 pi-ai 和 Anthropic 会话仍可恢复对话，但缺少执行证据时无法提供同等恢复保证。

当前会话一旦记录未知执行结果也会立即阻止新消息和自动唤醒。同批重复工具 ID 在派发前拒绝。结果先写入历史，`ToolResultsReady` 只接收结果副本，可通过 `followups` 追加合法用户消息。首轮成功且答复已保存后才生成标题，最多等待 5 秒，失败后保留默认标题。

恢复保证面向本地文件系统上的单进程会话和进程异常退出。同一目录下写入串行，旧 controller 在修改槽位前校验检查点位置、代次及重试前缀，冲突时应重新打开。没有跨进程写锁，也不承诺外部副作用恰好一次。

工具意图、结果和异步交付仍逐次等待权威检查点。日志只写变化的消息摘要，私有槽位按已确认字节前缀追加，历史改写或异步状态变化时切换槽位。每轮更新 `session.json`，较大的 `snapshot.json`、`lead-messages.json` 和 `conversation.json` 在主运行次数为 1、2、4、8 等时刷新。直接读取这些文件可能看到旧视图，使用 `getSnapshot()` 查看现场，调用 `flush()` 或成功 `close()` 可完整刷新。新版能读旧检查点，升级写入后应使用新版恢复。

## 可靠性与性能验证

以下三组数据于 2026-12-23 在同一工作区离线实测。环境为 macOS 27.3 arm64、Node v24.24.0、pnpm 11.0.9，HEAD 为 `a1a8c0a`，工作区含未提交改动（dirty）。P50 和 P95 均按最近秩计算。CI 运行单轮矩阵、契约评测和当前版本写量检查，`pnpm test` 不包含这些基准。

### 持久化写量与恢复耗时

运行 `pnpm bench:persistence --compare`。本地需有 `tar`，且 Git 历史包含 `a1a8c0a`。脚本导出该提交的源码，使用相同依赖和负载依次测量基线与当前代码。仅检查当前版本可用 `pnpm bench:persistence`。

每版一个固定标题会话，每轮用户和脚本回复各 200 个 ASCII 字符。累计字节包含初始化以来日志、私有槽和视图的成功写入，不含关闭。各档预热 5 次、计时 50 次 `resume()`，两版共 440 次恢复均核对消息、摘要与恢复状态。

| 轮数 | 基线累计写入 B | 当前累计写入 B | 基线恢复 P50 / P95 ms | 当前恢复 P50 / P95 ms |
| ---: | -------------: | -------------: | --------------------: | --------------------: |
|   10 |        375,884 |        116,467 |         1.867 / 2.508 |         1.853 / 3.349 |
|   20 |      1,358,939 |        234,238 |         3.190 / 3.942 |         3.326 / 4.112 |
|   40 |      5,149,349 |        469,196 |         6.356 / 7.391 |         6.399 / 6.769 |
|   80 |     20,028,019 |        938,717 |       13.806 / 15.093 |       12.724 / 13.276 |

80 轮写量减少 **95.31%**，计入最终 `close()` 后从 20,349,072 降至 1,259,784 字节。40 至 80 轮的累计写量倍率由 3.889 降至 2.001，符合固定追加负载下从 O(n²) 到 O(n) 的预期。回归门槛为低于 2.5 倍。频繁刷新、历史改写和大量异步状态变化会增加写量。这里测量应用层字节和热缓存恢复耗时，不能推断物理写放大或 CPU 复杂度。

### 确定性故障恢复矩阵

运行 `pnpm bench:reliability`（默认 20 轮），快速验证用 `pnpm bench:reliability --rounds 1`。每次创建独立会话目录，前 8 个窗口等子进程通知后发送并核验 `SIGKILL`，后 4 个在进程内注入故障或并发写入。**240/240 通过**。耗时覆盖场景执行与恢复断言，包括子进程启动，不含临时目录创建和删除。

| 场景                   | 窗口                     | 通过/总数 |  P50 ms |  P95 ms |
| :--------------------- | :----------------------- | --------: | ------: | ------: |
| `before_intent`        | 写入工具意图前           |     20/20 | 323.465 | 355.069 |
| `after_intent`         | 意图已提交，工具未执行   |     20/20 | 345.780 | 358.814 |
| `after_effect`         | 副作用已发生，结果未提交 |     20/20 | 350.371 | 359.500 |
| `after_result`         | 首个工具结果已提交       |     20/20 | 328.735 | 339.619 |
| `model_reply`          | 模型已回复，答复未提交   |     20/20 | 323.698 | 329.562 |
| `async_saved`          | 异步结果已保存，未注入   |     20/20 | 343.428 | 352.126 |
| `async_injected`       | 已注入，交付未确认       |     20/20 | 348.469 | 363.652 |
| `async_confirmed`      | 已确认交付，模型未返回   |     20/20 | 317.793 | 327.307 |
| `live_uncertain`       | 当前会话出现未知结果     |     20/20 | 155.878 | 169.816 |
| `concurrent_writers`   | 双写者争用同一检查点     |     20/20 |  65.181 |  67.741 |
| `hook_throw`           | 结果钩子清空副本后抛错   |     20/20 | 103.578 | 113.455 |
| `cancel_cleanup_throw` | 取消时工具清理抛错       |     20/20 |  61.082 |  73.947 |

未知结果放行 **0/120**（3 个窗口各测用户消息和有待交付结果的自动唤醒），重复副作用 **0/80**（4 个已执行工具窗口），已确认结果丢失 **0/100**（2 个工具结果窗口和 3 个异步交付窗口），取消误报 `confirmed` **0/20**，旧写者损坏槽位 **0/20**。分母按适用检查计。覆盖本地进程异常退出与进程内竞争，不涵盖断电、跨进程写锁或外部系统的恰好一次保证。

### 压缩与 Provider 离线契约

运行 `pnpm bench:contracts`。中文长对话、大段代码、超长工具输出、完整工具调用对、上下文溢出后的紧急压缩、不可用摘要共 6 类。最后一类分别返回空白和 `length`，共 7 次评测。每次先生成上一轮摘要，再追踪初始约束、上一轮摘要事实、中段事实和末尾任务。

| 指标                       |          实测 | 分母                                    |
| :------------------------- | ------------: | :-------------------------------------- |
| 锚点进入摘要输入或留在原文 | 28/28（100%） | 7 次 × 4 个锚点                         |
| 工具调用与结果失配         |           0/8 | 按调用 ID 检查，整对位于同一区域        |
| 无效摘要覆盖原文           |           0/2 | 空白、截断各一次                        |
| `maxTokens` 越界           |          0/40 | 压缩相关 16 次、Provider 恢复 24 次请求 |
| 双通道决策一致             |           4/4 | 比较模型选择及输出预算序列，并核对预期  |
| 双通道退避一致             |           4/4 | 逐组比较循环请求的完整延时序列          |

`return-error` 与 `direct-reject` 都通过 pi-ai 适配器和实际模型循环。覆盖 429 + `Retry-After`（7,000 ms）、HTTP 200 后传输失败（500 ms）、连续 529（依次退避 500、1,000、2,000 ms 后切换至输出上限为 512 token 的小模型）、429 恢复后遇到 `length`（输出预算从 8,000 升至模型上限 12,000）。固定随机抖动为零，记录定时器参数。评测只验证所选事实的信息通路、估算窗口与恢复行为，不衡量真实模型摘要质量或网络延迟。

## 迁移已有嵌入代码

- 自定义工具 handler 从字符串返回值改为 `ToolExecutionResult`，例如 `{ status: "completed", output: "done" }`；可供模型修正的失败使用对应状态，存储和运行时故障继续抛出。
- 直接调用 `agentLoop()` 时可传 `signal`；需要运行记录、按 ID 取消及所属工作的收尾时改用 `AgentRuntime`。`createAppContext()` 消费者在退出时应关闭 `app.agentRuntime` 和工具 providers。
- `handleAutoWake()` 的结果现在可能为 `undefined`；等待异步工作时同时考虑活动工作与待交付结果，参照上面的嵌入示例。
- 需要保存与恢复保证时通过 `SessionController` 执行和 `flush()`；不要向新版 `events.jsonl` 直接追加无检查点事件。恢复未决项后，用 `resolveRecovery()` 保存决定，再明确提交下一条消息。

## 开发

```text
src/core/   可嵌入的引擎与公共导出
src/tui/    Ink/React 客户端
examples/   嵌入与自定义工具示例
```

| 模块                 | 职责                                                                  |
| -------------------- | --------------------------------------------------------------------- |
| `agent/`、`loop/`    | Agent 身份与消息、运行终态与取消、模型及工具循环                      |
| `tools/`、`app/`     | 工具校验与派发、共享连接、子代理及后台工作的装配与归属                |
| `session/`、`async/` | 主运行准入、结果交付、检查点保存、恢复、投影与报告                    |
| `providers/`         | pi-ai 模型接入、请求取消与错误信息；core 其他模块只依赖 provider 契约 |
| `src/tui/`           | 通过 controller 和 view events 展示状态、处理输入与权限请求           |

| 命令                   | 用途                 |
| ---------------------- | -------------------- |
| `pnpm dev`             | 从源码启动 TUI       |
| `pnpm dev:watch`       | 监听源码变动并重启   |
| `pnpm build`           | 清理并编译到 `dist/` |
| `pnpm start`           | 运行已构建的 TUI     |
| `pnpm test`            | 运行测试             |
| `pnpm typecheck`       | 检查 `src/` 类型     |
| `pnpm typecheck:tests` | 检查源码与测试类型   |
| `pnpm lint`            | ESLint               |
| `pnpm format:check`    | 检查格式             |

`TERM=dumb` 会启用 ASCII 显示。组件测试包含 Unicode 输出断言，在此环境下可用 `TERM=xterm-256color pnpm test` 运行。工程约束和代理工作说明见 [AGENTS.md](AGENTS.md)。

## License

MIT © mothieras
