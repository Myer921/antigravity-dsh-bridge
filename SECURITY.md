# 安全

## 报告漏洞

用 GitHub 的 [Security Advisories](https://github.com/Myer921/antigravity-dsh-bridge/security/advisories/new) 私下报告，不要开公开 issue。请附上复现步骤、DSH 版本、插件版本，能带最小配置片段最好。

## 攻击面

这个插件在本机同时开了两个监听端口，并通过子进程调用 `agy`：

| 面 | 默认状态 | 风险点 |
|---|---|---|
| 模型通道 `127.0.0.1:8792/v1` | 仅回环 | 未设 `AGY_BRIDGE_KEY` 时不校验 Authorization；本机任意进程都能调用，花的是你的账号额度 |
| MCP 通道 `127.0.0.1:8793/mcp` | 仅回环 + 随机 Bearer token（0600 文件） | token 泄漏等于文件访问权限泄漏 |
| MCP 文件工具 | roots 约束 + realpath 校验 | 符号链接、`.ssh`/`.aws`/`.env` 等敏感段默认拒绝 |
| `allowWrite` / `allowBash` | 默认关闭 | 打开后 agy 能写 roots 内文件、执行命令 |
| `agy` 子进程 | 继承宿主环境 | 没设 `proxyUrl` 时会清掉宿主残留的 `HTTP(S)_PROXY`，防止请求被带进死代理 |

## 部署建议

- 不要设 `allowRemote: true`，不要把 8792/8793 暴露到局域网或公网。
- 设 `AGY_BRIDGE_KEY`，并把同一个值配给 profile 的 `apiKeyEnv`。
- `mcp.roots` 只列真正需要的目录，不要直接给 `$HOME`。
- 确认不需要写文件和执行命令时，保持 `allowWrite` / `allowBash` 为 `false`。
- 审计日志在 `$DSH_HOME/agy/mcp-audit.log`，权限固定 0600；怀疑被调用时先看它。
