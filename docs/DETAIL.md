# Antigravity 桥与 DSH 控制台

`antigravity-dsh-bridge` 把 agy CLI 接入 DSH，并提供两层能力：

- 模型运行时：DSH 通过 `127.0.0.1:8792/v1` 调用 agy，工具调用经 MCP 投影回 DSH，由 DSH 自己执行审批、沙箱和记录。
- 原生控制台：DSH 左侧「Antigravity」面板展示桥状态、模型、工作区 roots、ACP 会话和活动请求；「新建 agy 对话」仍然创建普通 DSH Session。

两个端口都由本插件在 Host 侧监听，agy 全程走 stdio、不监听端口：

- `8792` 南向：DSH 的 `llm-pi-ai` provider 连进来，插件把请求转成 agy 的 ACP/print 会话。
- `8793` 北向：插件通过 ACP `session/new` 的 `mcpServers` 把地址和 Bearer token 递给 agy，agy 连进来调用 DSH 投影的工具。

`mcp.enabled: false` 可关掉 8793（同时失去工具投影）；8792 是 provider 的依赖，不可关。

浏览器只访问 DSH 同源的 `/api/agy/state`、`/api/agy/roots`、`/api/agy/cancel`、`/api/agy/quota`。MCP token、环境变量、提示词正文和工具参数不会进入这些响应。

## 安装前置

装法有三种（GitHub 包、克隆目录、只解包看结构），命令见仓库 README 的「安装」一节。不管走哪种，都要满足：

1. 本机装了 `agy` CLI（Antigravity 官方 CLI），并且已经用你的 Antigravity 账号登录过。桥不持有、不读取、不转发任何 OAuth 凭据，只用 agy 自己的登录态。
2. DSH 版本满足 `^0.2.2-rc.5`。
3. profile 的 `@deepseek-ai/dsh-llm-pi-ai` 里有指向本桥的 provider（见下文「provider 配置」）。

## 使用

1. 在 DSH 模型选择器中选择 `Antigravity (agy CLI 桥)` 下的模型。
2. 需要查看桥状态或修改允许根目录时，打开左侧「Antigravity」面板。
3. 在「模型」页选择工作区和模型，点击「新建 agy 对话」回到 DSH 原生会话。

## provider 配置

桥只负责起服务；模型路由由 profile 层的 `@deepseek-ai/dsh-llm-pi-ai` 指向本端口：

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      agy:
        displayName: Antigravity (agy CLI 桥)
        api: openai-completions
        baseURL: http://127.0.0.1:8792/v1
        apiKeyEnv: AGY_BRIDGE_KEY
        models:
          - id: gemini-3.8-flash-high
            name: Gemini 3.8 Flash High (agy)
            contextWindow: 1000000
            input: [text, image]
          - id: claude-sonnet-4-6
            name: Claude Sonnet 4.6 (agy)
            contextWindow: 200000
            maxTokens: 32000
            input: [text, image]
```

模型 id 必须与 agy 账号可用的模型一致，也必须与插件配置里的 `geminiModels` 对齐（见「代理与模型分流」）。上例只列两个，按需要补全。

## 图片阅读

- provider 里的模型需要声明 `input: [text, image]`（或多行列表写法），否则 DSH 不会把图片交给桥。
- DSH 的 OpenAI `image_url` data URI 会转成 ACP `{ type: 'image', data, mimeType }`；print fallback 也携带相同图片块。
- ACP 冷路径发送全部图片，暖路径只发送新增图片；纯图片消息受支持。
- 仅接受 PNG/JPEG/WebP/GIF 的规范 base64，远程 URL 不在 Host 侧拉取。
- 默认请求体 24 MiB、单图 8 MiB、总计 20 MiB、最多 8 张；超限返回 400/413。
- `/health.images` 记录图片请求数、块数、最近字节数和最近错误。

## 提示词过滤

默认开启，只影响 `context.modelSelection.provider === 'agy'` 的请求：按配置的 section 前缀/名称和消息来源类型删除注入块，避免本地 harness 的注入内容被带进 agy 会话。AGENTS、人格、工具说明、runtime/time/skill context 全部保留。

```yaml
- id: agy-bridge
  name: 'antigravity-dsh-bridge'
  config:
    promptFilter:
      enabled: true
      provider: agy
      sectionPrefixes: ['uncensored:']
      sectionNames: []
      messageSourceKinds: ['refusal-retry']
```

`enabled: false` 完全关闭；`sectionPrefixes` / `sectionNames` / `messageSourceKinds` 按需增减。桥梁还会清理历史消息里匹配同一规则的旧注入块。`/health.promptFilter` 只显示过滤计数和最近命中的 section/source 名称，不记录正文。

## 额度徽章

- 仅在当前 provider 为 `agy` 时显示，格式为 `5h 65% · 周 89%`。
- 数据源是官方 `agy -p "/usage" --output-format json`，文档见 <https://antigravity.google/docs/cli/commands/usage/>。
- Host 侧缓存 60 秒、单飞刷新、15 秒超时；失败时保留旧数据并标记 stale。
- 徽章悬停显示 UTC 重置时间，点击打开 Antigravity 面板；浏览器不接触 OAuth token。

## 代理与模型分流

- `proxyUrl` 留空表示直连，并清掉宿主环境里残留的 `HTTP(S)_PROXY`，避免请求被带进死代理。
- 只有模型 id 以 `gemini` 开头时才会注入 `proxyUrl`；Claude / GPT-OSS 走直连。
- `geminiModels` 决定哪些模型算 gemini 系，默认是三个 `gemini-3.8-flash-*`；换了模型目录要同步改，否则分流会错。

## 冷启动与可靠性

- 工具签名只包含工具名和参数 schema，忽略动态描述，便于跨会话复用预热会话。
- 工具请求完成后延迟 10 秒在后台创建空白 ACP 会话；下一轮同模型、同工具集可直接复用。
- 首 token 超过 90 秒未输出时，桥会取消该会话并用同一模型重试一次；已有正文或工具调用时不会重试。
- 面板「状态」页展示预热会话数，`/health` 也包含分阶段耗时和首 token 超时计数。
- agy 的 ACP thought chunk 默认转成 `reasoning_content`；若 agy 直接把思考写进普通正文，桥只识别明确的思考/答案标题并拆分。DSH 会话会渲染可折叠思考块，非流式响应也会带回 `reasoning_content`。

## 安全边界

- 模型通道与 MCP 通道默认都只绑 `127.0.0.1`；非回环监听要显式 `allowRemote: true`。
- MCP 工具受 roots 约束，并做词法路径与 realpath 双重校验，拒绝符号链接越界；`.ssh`、`.aws`、`.env`、`.credentials.yaml` 等默认拒绝段始终生效。
- `allowWrite` / `allowBash` 默认关闭，需要时在配置里显式打开。
- 设了 `AGY_BRIDGE_KEY` 时 `/v1` 校验 `Authorization: Bearer`；没设时仅靠回环地址隔离，启动日志会明确告警。
- 每次工具调用写脱敏审计，审计文件固定 0600。

## 限制

- 面板不编辑代理、并发、超时等 profile 配置；只读展示这些参数。
- agy 上游延迟不可预测，面板展示真实统计，不用单次读数判断健康。
- 没有 `dev:web` watcher 时，修改 `client.js` 后需要重启 DSH 并刷新页面。
- 工具调用依赖 agy 的 MCP 能力；agy 在 `session/new` 阶段就要枚举工具，带工具的请求冷启动开销明显。
