# antigravity-dsh-bridge

把 Antigravity（`agy` CLI）桥成 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）的原生模型与工具运行时，并在 DSH 左侧提供一个「Antigravity」控制台。

- 模型接口：`127.0.0.1:8792/v1/chat/completions`（OpenAI 兼容），健康检查在 `/health`。
- 工具接口：`127.0.0.1:8793/mcp`，agy 通过 MCP 调用 DSH 投影出来的 `dsh__*` 工具，执行仍由 DSH 完成。
- 控制台：同源 `/api/agy/state`、`/api/agy/roots`、`/api/agy/cancel`、`/api/agy/quota`。
- 额度徽章：在 agy 会话输入栏显示 Gemini 组的 5 小时与周剩余额度，点击打开面板。

插件本体零第三方 npm 依赖，只需要 Node 内置模块。

## 前置条件

| 项 | 要求 |
|---|---|
| DSH | `^0.2.2-rc.5`（见 `package.json` 的 `engines.dsh`） |
| Node | `>=24.9.0`（DSH 本身的要求） |
| agy CLI | 已安装并在 `PATH` 上，且**已用你的 Antigravity 账号登录** |
| 账号 | 能正常使用 Antigravity 的模型；插件不携带任何凭据 |

桥不读取、不缓存、不转发 OAuth token，agy 用自己的登录态跑。额度徽章走官方 `agy -p "/usage" --output-format json`。

## 安装

先做一次前置检查：

```bash
agy -p "/usage" --output-format json
```

能返回 JSON 说明 agy 已登录、桥有东西可驱动。命令不存在就先装 agy CLI；返回 `not authenticated` 或 `sign in` 就先登录 agy。

**不需要 `npm install`，也不需要构建**：仓库里已经带好 `client.js` 产物，装完重组一次就能用。

### 方式 A：从 GitHub 装进 profile（推荐）

让 agent 调插件管理器一步到位：`install_bundle`，target 填 `github:Myer921/antigravity-dsh-bridge`。

或者在 profile 目录手动装，再把它加进 `dsh.profile.bundles`：

```bash
cd ~/.dsh-next/profiles/<你的 profile>
pnpm add github:Myer921/antigravity-dsh-bridge
```

```json
"dsh": {
  "profile": {
    "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "antigravity-dsh-bridge"]
  }
}
```

手动改完 `package.json` 后重启 DSH，或在 Plugins 里对该行重新启用一次。

### 方式 B：克隆到本地

```bash
git clone https://github.com/Myer921/antigravity-dsh-bridge.git
```

然后 **Plugins → Add plugin** 选这个目录；或 `install_bundle` 指向目录绝对路径。这条路径改代码即时生效，适合自己改。

### 方式 C：只看文件结构

```bash
npm pack github:Myer921/antigravity-dsh-bridge
tar tzf ./*.tgz | head -40
```

### 接上模型 provider

三种方式装完都要做同一件事：在 profile 的 `cordis.patch.yml` 里给 `@deepseek-ai/dsh-llm-pi-ai` 加一个 `agy` provider，指向 `http://127.0.0.1:8792/v1`，`apiKeyEnv: AGY_BRIDGE_KEY`。完整片段见 [docs/DETAIL.md](docs/DETAIL.md#provider-配置)。

### 升级

重装同一个 spec 会拉到最新 commit：`install_bundle` 指向 `github:Myer921/antigravity-dsh-bridge`，再 `set_plugin enabled: true` 触发 profile 重组；`client.js` 变了的话刷新页面。

### 卸载

`remove_bundle` 指向 `antigravity-dsh-bridge`。profile 里的 `agy` provider 段记得一起删，否则模型选择器里会留一个调不通的条目。

模型 id 要同时出现在两处：profile 的 provider `models` 和插件配置的 `geminiModels`（决定哪些模型走代理分流）。两边对不上时，代理分流和额度徽章会走错。

## 配置

bundle 默认插一行 `agy-bridge`，可以按需覆盖：

```yaml
- id: agy-bridge
  name: 'antigravity-dsh-bridge'
  config:
    binary: agy              # agy 可执行文件，默认从 PATH 找
    port: 8792               # 模型通道；改端口见「两个端口分别是什么」
    bridgeToken: ''          # 设置后 /v1 校验 Authorization: Bearer
    proxyUrl: ''             # 留空直连；只对 gemini 系生效
    geminiModels: ['gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low']
    mcp:
      port: 8793             # MCP 通道；改端口同样要同步 provider baseURL
      roots: ['/path/to/allowed/root']
      allowWrite: false
      allowBash: false
    transport: acp           # acp（默认）| print
```

`mcp.roots` 为空时会回落到 `$HOME` 并打警告。`allowWrite` / `allowBash` 默认关闭。

## 两个端口分别是什么

这两个端口都是本插件在 Host 侧起的，不是 agy 开的。agy 全程走 stdio——`spawn('agy', ['acp'], { stdio: ['pipe','pipe','pipe'] })`——插件不连 agy 的任何端口。

| 端口 | 谁监听 | 谁连接 | 作用 |
|---|---|---|---|
| 8792 | 插件（`lib/index.js` 的 bridge） | DSH 的 `llm-pi-ai` provider | 南向模型入口：`/v1/chat/completions`、`/health`、`/admin/roots` |
| 8793 | 插件（`lib/mcp.js` 的 MCP server） | agy 子进程 | 北向工具入口：`/mcp`，agy 调 `dsh__*` 工具，插件翻成 `tool_calls` 交回 DSH |

8793 不是自己找上来的：插件在 ACP `session/new` 的 `mcpServers` 参数里把 `http://127.0.0.1:8793/mcp` 连同 `Authorization: Bearer` 一起递给 agy。token 存在 `$DSH_HOME/agy/mcp-token`，权限 0600。

`mcp.enabled: false` 可以整个关掉 8793，代价是 agy 看不到 DSH 的工具；8792 关不掉，provider 要连它。两个端口都只绑 `127.0.0.1`。

改端口要动两处：插件配置里的 `port` / `mcp.port`，以及 profile 里 provider 的 `baseURL`。只改一处，请求会打到没人监听的地址上。

## 三条链路

1. **DSH 用 agy 模型**：DSH(pi-ai) → `/v1/chat/completions` → agy ACP/print → 上游。
2. **agy 用 DSH 工具**：本次请求的 DSH 工具投影成 `dsh__*` MCP 工具；agy 调用后桥翻译成 OpenAI `tool_calls`，DSH 自己执行并回填结果。
3. **DSH 控制 agy**：左侧原生面板读取脱敏健康快照、编辑 roots、取消活动请求；聊天仍复用 DSH Session 与 Conversation。

## 安全边界

- 模型通道与 MCP 通道默认只绑回环；非回环监听要显式 `allowRemote: true`。
- MCP 文件工具受 roots 约束，做词法路径与 realpath 双重校验，拒绝符号链接越界。
- `.ssh`、`.gnupg`、`.aws`、`.env`、`.credentials.yaml`、`id_rsa`、`id_ed25519` 等默认拒绝段始终生效。
- 没设 `AGY_BRIDGE_KEY` 时 `/v1` 不校验 Authorization，只靠回环地址隔离，启动日志会明确告警。
- 工具调用写脱敏审计，审计文件固定 0600。

## 开发与验证

```bash
npm test              # 81 个用例，纯 node:test，不需要安装依赖
npm run check:client  # client.js 与 src/ 是否一致
npm run check:identifiers
npm run check:all     # 上面三项一起跑
npm run build:client  # 改过 src/client.template.js 后重建 client.js
```

`test/identifiers.mjs` 检查跨作用域裸调用，避免「带工具请求才触发 ReferenceError」这类事故。`test/runtime.test.mjs` 和 `test/control-api.test.mjs` 覆盖请求取消、roots、工具投影和响应脱敏。`test/profile-images.test.mjs` 用仓库内夹具校验 provider 的图片声明，不会读你本机的 profile（要对照真实配置可以设 `DSH_PROFILE_PATCH`）。

## 目录

```text
lib/      Host 侧：bridge 服务、ACP 传输、MCP 服务端、额度、图片、控制 API
src/      客户端源码与构建输入（template / css / 文案）
client.js 由 src/ 生成的浏览器产物，不要手改
test/     node:test 用例与 profile 夹具
docs/     bundle 详情页文档
```

## 已知限制

- 上游 Gemini 延迟不可预测；同一条短请求实测可从十几秒到数分钟，桥这一侧改不动。
- 带工具的请求需要 agy 在 `session/new` 阶段枚举 MCP 工具，冷启动开销明显。
- 面板不编辑 profile 的网络、并发、超时配置，只读展示。
- 没有 `dev:web` watcher 时，`client.js` 变更需要重启 DSH 后刷新页面。

## 许可

MIT，见 [LICENSE](LICENSE)。`agy` 与 Antigravity 属于 Google，本项目只调用其 CLI，不分发其任何组件或凭据。
