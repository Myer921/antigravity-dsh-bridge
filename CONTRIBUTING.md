# 贡献

## 本地开发

```bash
npm test              # 81 个用例，零依赖
npm run check:client  # client.js 与 src/ 一致性
npm run check:identifiers
npm run check:all
```

改 `src/client.template.js`、`src/client.css`、`src/client-messages.json` 之后必须跑 `npm run build:client`，并提交重建后的 `client.js`。CI 用 `check:client` 卡这一点。

## 提交前

- `npm run check:all` 全绿。
- 新增配置项时同步更新 `README.md` 的配置段与 `docs/DETAIL.md`。
- 不要提交 `*.bak-*`、`node_modules/`、`.tgz`。
- 客户端只能访问同源 `/api/agy/*`，不要把桥 token、MCP token 或上游地址写进浏览器代码。

## 代码约定

- Host 侧全部用 `node:` 内置模块，不引入第三方依赖。
- 所有对外可见文案走 `locale/zh.json` 与 `locale/en.json`，客户端通过 `ctx.locale.register` 注册。
- 资源注册放在 `apply` 里的 `ctx.effect` / `ctx.on`，并返回清理函数。
- 与 DSH 版本强耦合的扩展点（`system-prompt/assemble`、`agent/pre-step`、`connection.fetch.register`）改动时，同步更新 `engines.dsh`。

## 报告问题

功能问题走 GitHub Issues；安全问题走 [SECURITY.md](SECURITY.md) 的渠道，不要开公开 issue。
