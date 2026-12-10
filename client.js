window.__ModuleLoader__.load({
  id: 'antigravity-dsh-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React
    const MESSAGES = {"zh":{"panel.title":"Antigravity","panel.subtitle":"agy 桥与 DSH 原生会话控制台","quota.weekShort":"周","quota.reset":"重置","quota.loading":"正在读取额度","quota.stale":"刷新失败，当前为旧数据","quota.aria":"agy 额度，点击打开 Antigravity 面板","tab.status":"状态","tab.models":"模型","tab.workspace":"工作区","tab.diagnostics":"诊断","action.refresh":"刷新","action.refreshing":"刷新中","action.retry":"重试","action.newChat":"新建 agy 对话","action.creating":"创建中","action.save":"保存 roots","action.saving":"保存中","action.cancel":"取消","action.cancelAll":"取消全部","action.cancelling":"取消中","field.workspace":"工作区","field.workspace.none":"不指定工作区","field.model":"模型","field.roots":"允许的根目录","field.roots.help":"每行一个绝对路径。保存后立即影响 agy 的 MCP 文件工具。","status.online":"在线","status.offline":"离线","status.enabled":"已启用","status.disabled":"已禁用","status.loading":"正在读取 agy 状态","status.stale":"当前显示的是最后一次成功快照，数据可能已过期","status.degraded":"降级","label.transport":"传输通道","label.bridge":"模型桥","label.requests":"请求","label.succeeded":"成功","label.failed":"失败","label.aborted":"中止","label.running":"运行中","label.sessions":"ACP 会话","label.prewarmed":"预热会话","label.lastModel":"最近模型","label.lastLatency":"最近延迟","label.lastError":"最近错误","label.version":"版本","label.binary":"agy 可执行文件","label.proxy":"代理","label.concurrency":"并发上限","label.timeout":"超时","label.mcp":"MCP 策略","label.rootsFile":"roots 文件","label.connections":"ACP 连接","label.activeRequests":"活动请求","label.cachedSessions":"缓存会话","label.phase":"阶段","label.elapsed":"耗时","label.connection":"连接","label.updated":"更新时间","label.promptChannel":"提示词通道","label.write":"允许写文件","label.bash":"允许执行命令","empty.noModels":"当前模型目录里没有可用的 agy 模型。","empty.noSessions":"还没有缓存的 ACP 会话。","empty.noRequests":"当前没有活动请求。","empty.noConnections":"还没有建立 ACP 连接。","empty.noError":"最近没有记录到错误。","error.loadFailed":"读取 agy 状态失败","error.timeout":"请求超时","error.actionFailed":"操作失败","error.catalogFailed":"读取模型目录失败","error.noModel":"请先选择一个 agy 模型。","error.rootsEmpty":"至少保留一个根目录。","error.rootsCorrupt":"roots 文件损坏，当前已 fail closed","notice.rootsSaved":"roots 已保存","notice.cancelled":"已取消请求","phase.queued":"排队中","phase.running":"运行中","unit.ms":"毫秒","unit.seconds":"秒","unit.minutes":"分钟"},"en":{"panel.title":"Antigravity","panel.subtitle":"agy bridge and native DSH session console","quota.weekShort":"week","quota.reset":"resets","quota.loading":"Loading quota","quota.stale":"Refresh failed; showing stale data","quota.aria":"agy quota, open the Antigravity panel","tab.status":"Status","tab.models":"Models","tab.workspace":"Workspace","tab.diagnostics":"Diagnostics","action.refresh":"Refresh","action.refreshing":"Refreshing","action.retry":"Retry","action.newChat":"New agy chat","action.creating":"Creating","action.save":"Save roots","action.saving":"Saving","action.cancel":"Cancel","action.cancelAll":"Cancel all","action.cancelling":"Cancelling","field.workspace":"Workspace","field.workspace.none":"No workspace","field.model":"Model","field.roots":"Allowed roots","field.roots.help":"One absolute path per line. Saving immediately changes agy MCP file access.","status.online":"Online","status.offline":"Offline","status.enabled":"Enabled","status.disabled":"Disabled","status.loading":"Reading agy status","status.stale":"Showing the last successful snapshot; data may be stale","status.degraded":"Degraded","label.transport":"Transport","label.bridge":"Model bridge","label.requests":"Requests","label.succeeded":"Succeeded","label.failed":"Failed","label.aborted":"Aborted","label.running":"Running","label.sessions":"ACP sessions","label.prewarmed":"Prewarmed sessions","label.lastModel":"Last model","label.lastLatency":"Last latency","label.lastError":"Last error","label.version":"Version","label.binary":"agy binary","label.proxy":"Proxy","label.concurrency":"Concurrency","label.timeout":"Timeout","label.mcp":"MCP policy","label.rootsFile":"Roots file","label.connections":"ACP connections","label.activeRequests":"Active requests","label.cachedSessions":"Cached sessions","label.phase":"Phase","label.elapsed":"Elapsed","label.connection":"Connection","label.updated":"Updated","label.promptChannel":"Prompt channel","label.write":"File writes","label.bash":"Shell commands","empty.noModels":"No agy models are available in the current model catalog.","empty.noSessions":"No cached ACP sessions yet.","empty.noRequests":"No active requests.","empty.noConnections":"No ACP connections yet.","empty.noError":"No recent error recorded.","error.loadFailed":"Failed to read agy status","error.timeout":"Request timed out","error.actionFailed":"Action failed","error.catalogFailed":"Failed to read the model catalog","error.noModel":"Choose an agy model first.","error.rootsEmpty":"Keep at least one root.","error.rootsCorrupt":"Roots file is corrupt; access is currently fail-closed","notice.rootsSaved":"Roots saved","notice.cancelled":"Cancelled requests","phase.queued":"Queued","phase.running":"Running","unit.ms":"ms","unit.seconds":"s","unit.minutes":"min"}}
    const CSS = ".agy-root {\n  min-height: 100%;\n  box-sizing: border-box;\n  overflow: auto;\n  padding: 24px clamp(16px, 3vw, 36px) 28px;\n  background: var(--dsw-alias-bg-base);\n  color: var(--dsw-alias-label-primary);\n  font: var(--dsw-font-s-14);\n}\n\nhtml[data-platform='darwin'] .agy-root { padding-top: calc(var(--dsh-frame-top-clearance, 0px) + 24px); }\n\n.agy-root *, .agy-root *::before, .agy-root *::after { box-sizing: border-box; }\n\n.agy-header {\n  display: flex;\n  align-items: flex-start;\n  justify-content: space-between;\n  gap: 20px;\n  margin-bottom: 22px;\n}\n\n.agy-title {\n  margin: 0;\n  color: var(--dsw-alias-label-primary);\n  font: var(--dsw-font-xl-24);\n}\n\n.agy-subtitle {\n  margin: 6px 0 0;\n  color: var(--dsw-alias-label-secondary);\n  font: var(--dsw-font-s-14);\n}\n\n.agy-tabs {\n  display: flex;\n  gap: 4px;\n  margin-bottom: 20px;\n  overflow-x: auto;\n  border-bottom: 0.5px solid var(--dsw-alias-border-l2);\n  scrollbar-width: thin;\n}\n\n.agy-tab {\n  flex: 0 0 auto;\n  appearance: none;\n  border: 0;\n  border-bottom: 2px solid var(--dsw-alias-border-inverted);\n  padding: 9px 14px;\n  background: var(--dsw-alias-bg-base);\n  color: var(--dsw-alias-label-secondary);\n  font: var(--dsw-font-s-strong-14);\n  cursor: pointer;\n}\n\n.agy-tab:hover { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }\n.agy-tab[data-active=\"true\"] { border-bottom-color: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-primary); }\n.agy-tab:focus-visible, .agy-button:focus-visible, .agy-icon-button:focus-visible, .agy-select:focus-visible, .agy-textarea:focus-visible {\n  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));\n  outline-offset: 2px;\n}\n\n.agy-card {\n  margin-bottom: 16px;\n  padding: 18px;\n  border: 0.5px solid var(--dsw-alias-border-l2);\n  border-radius: var(--dsw-radius-md);\n  background: var(--dsw-alias-bg-layer-1);\n}\n\n.agy-card-header {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 12px;\n  margin-bottom: 14px;\n}\n\n.agy-card-title {\n  margin: 0;\n  color: var(--dsw-alias-label-primary);\n  font: var(--dsw-font-base-strong-16);\n}\n\n.agy-grid {\n  display: grid;\n  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));\n  gap: 12px;\n}\n\n.agy-stat {\n  min-width: 0;\n  padding: 12px 14px;\n  border: 0.5px solid var(--dsw-alias-border-l1);\n  border-radius: var(--dsw-radius-sm);\n  background: var(--dsw-alias-bg-layer-2);\n}\n\n.agy-stat-label {\n  display: block;\n  margin-bottom: 6px;\n  color: var(--dsw-alias-label-secondary);\n  font: var(--dsw-font-xxs-12);\n}\n\n.agy-stat-value {\n  display: block;\n  overflow: hidden;\n  color: var(--dsw-alias-label-primary);\n  font: var(--dsw-font-base-strong-16);\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\n\n.agy-stat-value[data-tone=\"success\"] { color: var(--dsw-alias-state-success-primary); }\n.agy-stat-value[data-tone=\"warn\"] { color: var(--dsw-alias-state-warn-primary); }\n.agy-stat-value[data-tone=\"error\"] { color: var(--dsw-alias-state-error-primary); }\n\n.agy-row {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 14px;\n  padding: 9px 0;\n  border-bottom: 0.5px solid var(--dsw-alias-border-l1);\n}\n.agy-row:last-child { border-bottom: 0; }\n.agy-row-label { color: var(--dsw-alias-label-secondary); }\n.agy-row-value { min-width: 0; color: var(--dsw-alias-label-primary); text-align: right; overflow-wrap: anywhere; }\n\n.agy-list { display: grid; gap: 8px; }\n\n.agy-model {\n  display: flex;\n  align-items: flex-start;\n  gap: 10px;\n  padding: 12px 14px;\n  border: 0.5px solid var(--dsw-alias-border-l2);\n  border-radius: var(--dsw-radius-sm);\n  background: var(--dsw-alias-bg-layer-2);\n  cursor: pointer;\n}\n.agy-model:hover { border-color: var(--dsw-alias-border-selected); }\n.agy-model[data-selected=\"true\"] { border-color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-state-business-tertiary); }\n.agy-model input { margin-top: 3px; accent-color: var(--dsw-alias-state-business-primary); }\n.agy-model-name { display: block; color: var(--dsw-alias-label-primary); font: var(--dsw-font-s-strong-14); }\n.agy-model-id { display: block; margin-top: 3px; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); overflow-wrap: anywhere; }\n.agy-model-desc { display: block; margin-top: 6px; color: var(--dsw-alias-label-secondary); }\n.agy-badges { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 7px; }\n.agy-badge { padding: 2px 7px; border-radius: var(--dsw-radius-xs); background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxxs-11); }\n\n.agy-field { display: grid; gap: 7px; margin-bottom: 14px; }\n.agy-field-label { color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xs-strong-13); }\n.agy-field-help { color: var(--dsw-alias-label-tertiary); font: var(--dsw-font-xxs-12); }\n\n.agy-select, .agy-textarea {\n  width: 100%;\n  border: 0.5px solid var(--dsw-alias-border-l2);\n  border-radius: var(--dsw-radius-sm);\n  background: var(--dsw-alias-bg-layer-2);\n  color: var(--dsw-alias-label-primary);\n  font: var(--dsw-font-s-14);\n}\n.agy-select { min-height: 34px; padding: 6px 10px; }\n.agy-textarea { min-height: 150px; resize: vertical; padding: 10px 12px; line-height: 1.6; }\n.agy-textarea:disabled, .agy-select:disabled { opacity: 0.6; cursor: default; }\n\n.agy-button, .agy-icon-button {\n  appearance: none;\n  border: 0.5px solid var(--dsw-alias-border-l2);\n  border-radius: var(--dsw-radius-sm);\n  background: var(--dsw-alias-bg-layer-2);\n  color: var(--dsw-alias-label-primary);\n  font: var(--dsw-font-xs-strong-13);\n  cursor: pointer;\n}\n.agy-button { min-height: 32px; padding: 6px 12px; }\n.agy-icon-button { width: 30px; height: 30px; padding: 0; font-size: 16px; line-height: 1; }\n.agy-button:hover, .agy-icon-button:hover { border-color: var(--dsw-alias-border-selected); background: var(--dsw-alias-bg-layer-1); }\n.agy-button[data-primary=\"true\"] { border-color: var(--dsw-alias-state-business-primary); background: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-on-color); }\n.agy-button[data-danger=\"true\"] { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }\n.agy-button:disabled, .agy-icon-button:disabled { opacity: 0.5; cursor: default; }\n.agy-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }\n\n.agy-quota {\n  display: inline-flex;\n  align-items: center;\n  gap: 0;\n  min-height: 28px;\n  padding: 3px 9px;\n  border: 0.5px solid var(--dsw-alias-border-l2);\n  border-radius: var(--dsw-radius-sm);\n  background: var(--dsw-alias-bg-layer-2);\n  color: var(--dsw-alias-label-secondary);\n  font: var(--dsw-font-xxs-12);\n  white-space: nowrap;\n  cursor: pointer;\n}\n.agy-quota:hover { border-color: var(--dsw-alias-border-selected); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }\n.agy-quota:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }\n.agy-quota[data-tone=\"success\"] .agy-dot { background: var(--dsw-alias-state-success-primary); }\n.agy-quota[data-tone=\"warn\"] .agy-dot { background: var(--dsw-alias-state-warn-primary); }\n.agy-quota[data-tone=\"error\"] .agy-dot { background: var(--dsw-alias-state-error-primary); }\n\n.agy-banner {\n  margin-bottom: 16px;\n  padding: 10px 12px;\n  border: 0.5px solid var(--dsw-alias-border-l2);\n  border-radius: var(--dsw-radius-sm);\n  background: var(--dsw-alias-bg-layer-2);\n  color: var(--dsw-alias-label-secondary);\n}\n.agy-banner[data-tone=\"error\"] { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }\n.agy-banner[data-tone=\"warn\"] { border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-label); }\n.agy-banner[data-tone=\"success\"] { border-color: var(--dsw-alias-state-success-primary); color: var(--dsw-alias-state-success-primary); }\n\n.agy-empty { padding: 18px 0; color: var(--dsw-alias-label-tertiary); text-align: center; }\n.agy-muted { color: var(--dsw-alias-label-secondary); }\n.agy-code { color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); overflow-wrap: anywhere; }\n.agy-dot { display: inline-block; width: 7px; height: 7px; margin-right: 7px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); vertical-align: 1px; }\n.agy-dot[data-tone=\"success\"] { background: var(--dsw-alias-state-success-primary); }\n.agy-dot[data-tone=\"warn\"] { background: var(--dsw-alias-state-warn-primary); }\n.agy-dot[data-tone=\"error\"] { background: var(--dsw-alias-state-error-primary); }\n\n.agy-table-scroll { overflow-x: auto; }\n.agy-table { width: 100%; min-width: 560px; border-collapse: collapse; }\n.agy-table th, .agy-table td { padding: 9px 10px; border-bottom: 0.5px solid var(--dsw-alias-border-l1); text-align: left; vertical-align: middle; }\n.agy-table th { color: var(--dsw-alias-label-tertiary); font: var(--dsw-font-xxs-strong-12); white-space: nowrap; }\n.agy-table td { color: var(--dsw-alias-label-primary); font: var(--dsw-font-xs-13); }\n.agy-table tbody tr:last-child td { border-bottom: 0; }\n.agy-table-actions { text-align: right; }\n\n@media (max-width: 720px) {\n  .agy-root { padding: 16px 14px 20px; }\n  html[data-platform='darwin'] .agy-root { padding-top: calc(var(--dsh-frame-top-clearance, 0px) + 16px); }\n  .agy-header { align-items: stretch; flex-direction: column; }\n  .agy-card-header { align-items: flex-start; flex-direction: column; }\n}\n"
    const API = '/api/agy'
    const PANEL_ID = 'agy'
    const REFRESH_MS = 2000
    const STATE_TIMEOUT_MS = 8000
    const MODEL_TIMEOUT_MS = 15000

    function timeoutError() {
      const error = new Error('请求超时')
      error.code = 'TIMEOUT'
      return error
    }

    function errorText(error, t) {
      return error?.code === 'TIMEOUT' ? t('error.timeout') : (error?.message || String(error))
    }

    async function withTimeout(promise, timeoutMs) {
      let timer
      try {
        return await Promise.race([
          promise,
          new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError()), timeoutMs) }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }

    async function api(path, body, timeoutMs = 0) {
      const init = { credentials: 'same-origin', headers: { accept: 'application/json' } }
      const controller = timeoutMs > 0 ? new AbortController() : null
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
      if (controller) init.signal = controller.signal
      if (body !== undefined) {
        init.method = 'POST'
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      try {
        const response = await fetch(API + path, init)
        const payload = await response.json().catch(() => ({}))
        if (!response.ok || payload.ok === false) {
          const error = new Error(payload.error?.message || ('HTTP ' + response.status))
          error.code = payload.error?.code
          throw error
        }
        return payload.data
      } catch (error) {
        if (controller?.signal.aborted) throw timeoutError()
        throw error
      } finally {
        clearTimeout(timer)
      }
    }

    function formatDuration(ms, t) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
      if (ms < 1000) return Math.round(ms) + ' ' + t('unit.ms')
      if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + ' ' + t('unit.seconds')
      return Math.round(ms / 60000) + ' ' + t('unit.minutes')
    }

    function formatTime(value) {
      if (!value) return '—'
      const date = new Date(value)
      if (!Number.isFinite(date.getTime())) return String(value)
      return date.toLocaleString()
    }

    function shortId(value) {
      const text = String(value || '')
      return text.length > 18 ? text.slice(0, 10) + '…' + text.slice(-6) : text
    }

    function phaseLabel(phase, t) {
      return phase === 'running' ? t('phase.running') : t('phase.queued')
    }

    function Icon({ size = 18 }) {
      const edge = typeof size === 'number' ? size : 18
      return h('svg', {
        width: edge, height: edge, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M5 18.5 10.2 5h3.6L19 18.5M7.4 14h9.2' }),
      h('path', { d: 'M4.5 20.5h15' }))
    }

    function Dot({ tone }) {
      return h('span', { className: 'agy-dot', 'data-tone': tone || 'idle', 'aria-hidden': 'true' })
    }

    function Banner({ tone, children }) {
      return h('div', { className: 'agy-banner', 'data-tone': tone || 'info', role: tone === 'error' ? 'alert' : 'status' }, children)
    }

    function RetryButton({ onClick, t }) {
      return h('button', { type: 'button', className: 'agy-button', onClick }, t('action.retry'))
    }

    function Card({ title, children, actions }) {
      return h('section', { className: 'agy-card' },
        title || actions ? h('div', { className: 'agy-card-header' },
          title ? h('h2', { className: 'agy-card-title' }, title) : h('span'),
          actions ? h('div', { className: 'agy-actions' }, actions) : null) : null,
        children)
    }

    function Stat({ label, value, tone }) {
      return h('div', { className: 'agy-stat' },
        h('span', { className: 'agy-stat-label' }, label),
        h('strong', {
          className: 'agy-stat-value', 'data-tone': tone,
          title: typeof value === 'string' || typeof value === 'number' ? String(value) : undefined,
        }, value ?? '—'))
    }

    function Row({ label, value, code }) {
      return h('div', { className: 'agy-row' },
        h('span', { className: 'agy-row-label' }, label),
        code
          ? h('code', { className: 'agy-code agy-row-value' }, String(value ?? '—'))
          : h('span', { className: 'agy-row-value' }, String(value ?? '—')))
    }

    function Empty({ children }) {
      return h('div', { className: 'agy-empty' }, children)
    }

    function LoadingError({ error, onRetry, t }) {
      return h(React.Fragment, null,
        h(Banner, { tone: 'error' }, t('error.loadFailed') + ': ' + errorText(error, t)),
        h('div', { className: 'agy-actions' }, h(RetryButton, { onClick: onRetry, t })))
    }

    function Tabs({ tab, onTab, t }) {
      const refs = useRef([])
      const tabs = [
        ['status', t('tab.status')],
        ['models', t('tab.models')],
        ['workspace', t('tab.workspace')],
        ['diagnostics', t('tab.diagnostics')],
      ]
      const move = (event, index) => {
        let next = index
        if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
        else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length
        else if (event.key === 'Home') next = 0
        else if (event.key === 'End') next = tabs.length - 1
        else return
        event.preventDefault()
        onTab(tabs[next][0])
        refs.current[next]?.focus()
      }
      return h('div', { className: 'agy-tabs', role: 'tablist' }, tabs.map(([id, label], index) =>
        h('button', {
          key: id, ref: node => { refs.current[index] = node }, type: 'button',
          className: 'agy-tab', role: 'tab', id: 'agy-tab-' + id,
          'data-active': tab === id ? 'true' : 'false', 'aria-selected': tab === id,
          'aria-controls': 'agy-panel-' + id, tabIndex: tab === id ? 0 : -1,
          onClick: () => onTab(id), onKeyDown: event => move(event, index),
        }, label)))
    }

    function StatusView({ snapshot, error, onRetry, t }) {
      if (!snapshot) {
        return h(Card, null, error ? h(LoadingError, { error, onRetry, t }) : h(Empty, null, t('status.loading')))
      }
      const bridgeTone = snapshot.bridge?.ready ? 'success' : (snapshot.bridge?.error ? 'error' : 'warn')
      const transportTone = snapshot.acpFallbacks > 0 ? 'warn' : (snapshot.transport === 'acp' ? 'success' : 'idle')
      return h(React.Fragment, null,
        h('div', { className: 'agy-grid' },
          h(Stat, { label: t('label.bridge'), value: h('span', null, h(Dot, { tone: bridgeTone }), snapshot.bridge?.ready ? t('status.online') : t('status.offline')), tone: bridgeTone }),
          h(Stat, { label: t('label.transport'), value: snapshot.transport, tone: transportTone }),
          h(Stat, { label: t('label.version'), value: snapshot.version }),
          h(Stat, { label: t('label.requests'), value: snapshot.requests }),
          h(Stat, { label: t('label.succeeded'), value: snapshot.succeeded, tone: 'success' }),
          h(Stat, { label: t('label.failed'), value: snapshot.failed, tone: snapshot.failed ? 'error' : undefined }),
          h(Stat, { label: t('label.aborted'), value: snapshot.aborted, tone: snapshot.aborted ? 'warn' : undefined }),
          h(Stat, { label: t('label.running'), value: snapshot.running, tone: snapshot.running ? 'warn' : undefined }),
          h(Stat, { label: t('label.sessions'), value: snapshot.sessions }),
          h(Stat, { label: t('label.prewarmed'), value: snapshot.prewarmedSessions ?? 0 }),
          h(Stat, { label: t('label.lastModel'), value: snapshot.lastModel || '—' }),
          h(Stat, { label: t('label.lastLatency'), value: formatDuration(snapshot.lastMs, t) })),
        snapshot.bridge?.error
          ? h(Card, { title: t('label.bridge') }, h('div', { className: 'agy-code' }, snapshot.bridge.error))
          : null,
        h(Card, { title: t('label.lastError') },
          snapshot.lastError
            ? h('div', { className: 'agy-code' }, snapshot.lastError)
            : h(Empty, null, t('empty.noError'))),
        h(Card, { title: t('label.connections') },
          snapshot.connections?.length
            ? h('div', { className: 'agy-list' }, snapshot.connections.map(connection =>
                h('div', { className: 'agy-row', key: connection.key },
                  h('span', { className: 'agy-row-value' }, h(Dot, { tone: connection.ready ? 'success' : 'error' }), connection.key),
                  h('span', { className: 'agy-code' }, connection.dead || (connection.ready ? 'ready' : 'starting')))))
            : h(Empty, null, t('empty.noConnections'))))
    }

    function ModelsView({ catalog, workspaceItems, workspaceId, onWorkspace, model, onModel, creating, onCreate, onRetryModels, t }) {
      return h(React.Fragment, null,
        h(Card, { title: t('field.workspace') },
          h('div', { className: 'agy-field' },
            h('label', { className: 'agy-field-label', htmlFor: 'agy-workspace' }, t('field.workspace')),
            h('select', {
              id: 'agy-workspace', className: 'agy-select', value: workspaceId,
              onChange: event => onWorkspace(event.target.value),
            },
            h('option', { value: '' }, t('field.workspace.none')),
            (workspaceItems || []).map(workspace => h('option', { key: workspace.workspaceId, value: workspace.workspaceId }, workspace.title + ' — ' + workspace.path))))),
        h(Card, { title: t('field.model'), actions: [h(RetryButton, { key: 'retry', onClick: onRetryModels, t })] },
          catalog.loading ? h(Empty, null, t('status.loading'))
            : catalog.error ? h(React.Fragment, null,
                h(Banner, { tone: 'error' }, t('error.catalogFailed') + ': ' + catalog.error),
                h(RetryButton, { onClick: onRetryModels, t }))
              : catalog.models.length === 0 ? h(React.Fragment, null,
                  h(Empty, null, t('empty.noModels')),
                  h(RetryButton, { onClick: onRetryModels, t }))
                : h('div', { className: 'agy-list', role: 'radiogroup' }, catalog.models.map(item =>
                    h('label', { className: 'agy-model', key: item.id, 'data-selected': model === item.id ? 'true' : 'false' },
                      h('input', {
                        type: 'radio', name: 'agy-model', value: item.id,
                        checked: model === item.id, onChange: () => onModel(item.id),
                      }),
                      h('span', null,
                        h('span', { className: 'agy-model-name' }, item.name || item.id),
                        h('span', { className: 'agy-model-id' }, item.id),
                        item.description ? h('span', { className: 'agy-model-desc' }, item.description) : null,
                        item.reasoning?.efforts?.length
                          ? h('span', { className: 'agy-badges' }, item.reasoning.efforts.map(effort =>
                              h('span', { className: 'agy-badge', key: effort.id }, effort.name || effort.id)))
                          : null))))),
        h('div', { className: 'agy-actions' },
          h('button', {
            type: 'button', className: 'agy-button', 'data-primary': 'true',
            disabled: creating || !model, onClick: onCreate,
          }, creating ? t('action.creating') : t('action.newChat'))))
    }

    function WorkspaceView({ snapshot, error, onRetry, rootsDraft, onRootsDraft, rootsDirty, savingRoots, onSaveRoots, t }) {
      if (!snapshot) {
        return h(Card, null, error ? h(LoadingError, { error, onRetry, t }) : h(Empty, null, t('status.loading')))
      }
      const cfg = snapshot.config || {}
      const mcp = cfg.mcp || {}
      return h(React.Fragment, null,
        h(Card, { title: t('field.roots'), actions: [
          h('button', {
            key: 'save', type: 'button', className: 'agy-button', 'data-primary': 'true',
            disabled: !rootsDirty || savingRoots, onClick: onSaveRoots,
          }, savingRoots ? t('action.saving') : t('action.save')),
        ] },
          snapshot.roots?.error ? h(Banner, { tone: 'error' }, t('error.rootsCorrupt') + ': ' + snapshot.roots.error) : null,
          h('div', { className: 'agy-field' },
            h('textarea', {
              className: 'agy-textarea', value: rootsDraft, spellCheck: false, disabled: savingRoots,
              'aria-label': t('field.roots'), onChange: event => onRootsDraft(event.target.value),
            }),
            h('span', { className: 'agy-field-help' }, t('field.roots.help'))),
          h(Row, { label: t('label.rootsFile'), value: snapshot.roots?.file, code: true })),
        h(Card, { title: t('label.mcp') },
          h(Row, { label: t('label.write'), value: mcp.allowWrite ? t('status.enabled') : t('status.disabled') }),
          h(Row, { label: t('label.bash'), value: mcp.allowBash ? t('status.enabled') : t('status.disabled') }),
          h(Row, { label: 'MCP', value: (mcp.enabled ? t('status.enabled') : t('status.disabled')) + ' · ' + mcp.host + ':' + mcp.port, code: true })),
        h(Card, { title: t('label.transport') },
          h(Row, { label: t('label.binary'), value: cfg.binary, code: true }),
          h(Row, { label: t('label.proxy'), value: cfg.proxyUrl || '—', code: true }),
          h(Row, { label: t('label.promptChannel'), value: snapshot.promptChannel, code: true }),
          h(Row, { label: t('label.concurrency'), value: cfg.maxConcurrent }),
          h(Row, { label: t('label.timeout'), value: formatDuration(cfg.timeoutMs, t) })))
    }

    function DiagnosticsView({ snapshot, error, onRetry, cancelling, onCancel, onCancelAll, t }) {
      if (!snapshot) {
        return h(Card, null, error ? h(LoadingError, { error, onRetry, t }) : h(Empty, null, t('status.loading')))
      }
      const requests = snapshot.activeRequests || []
      const sessions = snapshot.sessionList || []
      return h(React.Fragment, null,
        h(Card, { title: t('label.activeRequests'), actions: requests.length ? [
          h('button', {
            key: 'all', type: 'button', className: 'agy-button', 'data-danger': 'true',
            disabled: cancelling === 'all', onClick: onCancelAll,
          }, cancelling === 'all' ? t('action.cancelling') : t('action.cancelAll')),
        ] : null },
          requests.length
            ? h('div', { className: 'agy-table-scroll' },
                h('table', { className: 'agy-table' },
                  h('thead', null, h('tr', null,
                    h('th', null, 'ID'), h('th', null, t('label.lastModel')),
                    h('th', null, t('label.phase')), h('th', null, t('label.elapsed')), h('th', null, t('action.cancel')))),
                  h('tbody', null, requests.map(request =>
                    h('tr', { key: request.id },
                      h('td', { className: 'agy-code', title: request.id }, shortId(request.id)),
                      h('td', null, request.model),
                      h('td', null, phaseLabel(request.phase, t)),
                      h('td', null, formatDuration(request.elapsedMs, t)),
                      h('td', { className: 'agy-table-actions' }, h('button', {
                        type: 'button', className: 'agy-button', 'data-danger': 'true',
                        disabled: cancelling === request.id, onClick: () => onCancel(request.id),
                      }, cancelling === request.id ? t('action.cancelling') : t('action.cancel'))))))))
            : h(Empty, null, t('empty.noRequests'))),
        h(Card, { title: t('label.cachedSessions') },
          sessions.length
            ? h('div', { className: 'agy-table-scroll' },
                h('table', { className: 'agy-table' },
                  h('thead', null, h('tr', null,
                    h('th', null, 'ID'), h('th', null, t('label.lastModel')),
                    h('th', null, t('label.connection')), h('th', null, t('label.updated')))),
                  h('tbody', null, sessions.map(session =>
                    h('tr', { key: session.sessionId },
                      h('td', { className: 'agy-code', title: session.sessionId }, shortId(session.sessionId)),
                      h('td', null, session.model),
                      h('td', { className: 'agy-code' }, session.connection || '—'),
                      h('td', null, formatTime(session.updatedAt)))))))
            : h(Empty, null, t('empty.noSessions'))))
    }

    function QuotaPill({ directory, readQuota, openPanel, t }) {
      const selection = React.useSyncExternalStore(directory.subscribe, directory.getSnapshot, directory.getSnapshot)
      const provider = selection.current?.provider
      const [quota, setQuota] = useState(null)
      const [error, setError] = useState(null)
      const [loading, setLoading] = useState(true)
      const sequence = useRef(0)

      const load = useCallback(async () => {
        const current = ++sequence.current
        setLoading(true)
        try {
          const value = await readQuota()
          if (current === sequence.current) {
            setQuota(value)
            setError(null)
          }
        } catch (reason) {
          if (current === sequence.current) setError(errorText(reason, t))
        } finally {
          if (current === sequence.current) setLoading(false)
        }
      }, [readQuota, t])

      useEffect(() => {
        if (provider !== 'agy') return
        let stopped = false
        let timer
        const tick = () => {
          if (stopped) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            timer = setTimeout(tick, 60000)
            return
          }
          load().finally(() => {
            if (!stopped) timer = setTimeout(tick, 60000)
          })
        }
        tick()
        return () => {
          stopped = true
          sequence.current += 1
          clearTimeout(timer)
        }
      }, [load, provider])

      if (provider !== 'agy') return null
      const group = quota?.groups?.find(item => /gemini/i.test(item.name)) || quota?.groups?.[0]
      const fiveHour = group?.buckets?.find(item => item.window === '5h')
      const weekly = group?.buckets?.find(item => item.window === 'weekly')
      const values = [fiveHour?.remainingPercent, weekly?.remainingPercent].filter(value => Number.isFinite(value))
      const lowest = values.length ? Math.min(...values) : null
      const tone = error || quota?.stale ? 'warn' : lowest === null ? 'idle' : lowest < 20 ? 'error' : lowest < 50 ? 'warn' : 'success'
      const label = '5h ' + (fiveHour ? fiveHour.remainingPercent + '%' : '--%')
        + ' · ' + t('quota.weekShort') + ' ' + (weekly ? weekly.remainingPercent + '%' : '--%')
      const hints = []
      if (fiveHour) hints.push('5h ' + fiveHour.remainingPercent + '% · ' + t('quota.reset') + ' ' + (fiveHour.resetAt ? formatTime(fiveHour.resetAt) : '--'))
      if (weekly) hints.push(t('quota.weekShort') + ' ' + weekly.remainingPercent + '% · ' + t('quota.reset') + ' ' + (weekly.resetAt ? formatTime(weekly.resetAt) : '--'))
      if (quota?.stale) hints.push(t('quota.stale'))
      if (error) hints.push(error)
      if (loading && !quota) hints.push(t('quota.loading'))
      return h('button', {
        type: 'button', className: 'agy-quota', 'data-tone': tone,
        title: hints.join('\n'), 'aria-label': t('quota.aria'), onClick: openPanel,
      }, h(Dot, { tone }), label)
    }

    function Panel({ t, loadModels, createChat, useWorkspaces }) {
      const [snapshot, setSnapshot] = useState(null)
      const [snapshotError, setSnapshotError] = useState(null)
      const [refreshing, setRefreshing] = useState(false)
      const [tab, setTab] = useState('status')
      const [catalog, setCatalog] = useState({ loading: true, models: [], error: null })
      const [catalogVersion, setCatalogVersion] = useState(0)
      const [workspaceId, setWorkspaceId] = useState('')
      const [model, setModel] = useState('')
      const [creating, setCreating] = useState(false)
      const [actionError, setActionError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [rootsDraft, setRootsDraft] = useState('')
      const [rootsDirty, setRootsDirty] = useState(false)
      const [savingRoots, setSavingRoots] = useState(false)
      const [cancelling, setCancelling] = useState(null)
      const loadSequence = useRef(0)
      const workspaceItems = useWorkspaces(state => state.items)

      const loadSnapshot = useCallback(async () => {
        const sequence = ++loadSequence.current
        setRefreshing(true)
        try {
          const data = await api('/state', undefined, STATE_TIMEOUT_MS)
          if (sequence === loadSequence.current) {
            setSnapshot(data)
            setSnapshotError(null)
          }
        } catch (error) {
          if (sequence === loadSequence.current) setSnapshotError(errorText(error, t))
        } finally {
          if (sequence === loadSequence.current) setRefreshing(false)
        }
      }, [t])

      useEffect(() => {
        let stopped = false
        let timer
        const tick = () => {
          if (stopped) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            timer = setTimeout(tick, REFRESH_MS)
            return
          }
          loadSnapshot().finally(() => {
            if (!stopped) timer = setTimeout(tick, REFRESH_MS)
          })
        }
        tick()
        return () => {
          stopped = true
          loadSequence.current += 1
          clearTimeout(timer)
        }
      }, [loadSnapshot])

      useEffect(() => {
        let alive = true
        setCatalog(current => ({ ...current, loading: true, error: null }))
        loadModels().then(value => {
          if (!alive) return
          const group = value.groups.find(item => item.id === 'agy')
          const failure = value.failures.find(item => item.id === 'agy')
          const models = group ? [...group.models] : []
          setCatalog({ loading: false, models, error: group ? null : (failure?.message || null) })
          setModel(current => models.some(item => item.id === current) ? current : (models[0]?.id || ''))
        }).catch(error => {
          if (alive) setCatalog({ loading: false, models: [], error: errorText(error, t) })
        })
        return () => { alive = false }
      }, [catalogVersion, loadModels, t])

      useEffect(() => {
        if (!snapshot || rootsDirty || savingRoots) return
        setRootsDraft((snapshot.roots?.roots || []).join('\n'))
      }, [snapshot, rootsDirty, savingRoots])

      useEffect(() => {
        if (!notice) return
        const timer = setTimeout(() => setNotice(null), 4000)
        return () => clearTimeout(timer)
      }, [notice])

      const retryModels = useCallback(() => {
        setCatalogVersion(value => value + 1)
      }, [])

      const onCreateChat = useCallback(async () => {
        if (!model) {
          setActionError(t('error.noModel'))
          return
        }
        setCreating(true)
        setActionError(null)
        try {
          await createChat({ workspaceId: workspaceId || undefined, model })
        } catch (error) {
          setActionError(errorText(error, t))
        } finally {
          setCreating(false)
        }
      }, [createChat, model, t, workspaceId])

      const onSaveRoots = useCallback(async () => {
        const roots = rootsDraft.split(/\r?\n/).map(value => value.trim()).filter(Boolean)
        if (roots.length === 0) {
          setActionError(t('error.rootsEmpty'))
          return
        }
        setSavingRoots(true)
        setActionError(null)
        try {
          const data = await api('/roots', { roots }, 10000)
          setSnapshot(current => current ? { ...current, roots: { ...current.roots, roots: data.roots } } : current)
          setRootsDraft(data.roots.join('\n'))
          setRootsDirty(false)
          setNotice(t('notice.rootsSaved'))
          await loadSnapshot()
        } catch (error) {
          setActionError(errorText(error, t))
        } finally {
          setSavingRoots(false)
        }
      }, [loadSnapshot, rootsDraft, t])

      const onCancel = useCallback(async requestId => {
        setCancelling(requestId)
        setActionError(null)
        try {
          const data = await api('/cancel', { requestId }, 10000)
          setNotice(t('notice.cancelled') + ' ' + data.cancelled)
          await loadSnapshot()
        } catch (error) {
          setActionError(errorText(error, t))
        } finally {
          setCancelling(null)
        }
      }, [loadSnapshot, t])

      const onCancelAll = useCallback(async () => {
        setCancelling('all')
        setActionError(null)
        try {
          const data = await api('/cancel', {}, 10000)
          setNotice(t('notice.cancelled') + ' ' + data.cancelled)
          await loadSnapshot()
        } catch (error) {
          setActionError(errorText(error, t))
        } finally {
          setCancelling(null)
        }
      }, [loadSnapshot, t])

      const views = {
        status: h(StatusView, { snapshot, error: snapshotError, onRetry: loadSnapshot, t }),
        models: h(ModelsView, {
          catalog, workspaceItems, workspaceId, onWorkspace: setWorkspaceId,
          model, onModel: setModel, creating, onCreate: onCreateChat, onRetryModels: retryModels, t,
        }),
        workspace: h(WorkspaceView, {
          snapshot, error: snapshotError, onRetry: loadSnapshot,
          rootsDraft, onRootsDraft: value => { if (!savingRoots) { setRootsDraft(value); setRootsDirty(true) } },
          rootsDirty, savingRoots, onSaveRoots, t,
        }),
        diagnostics: h(DiagnosticsView, { snapshot, error: snapshotError, onRetry: loadSnapshot, cancelling, onCancel, onCancelAll, t }),
      }

      return h('div', { className: 'agy-root', 'data-agy-panel': '' },
        h('div', { className: 'agy-header' },
          h('div', null,
            h('h1', { className: 'agy-title' }, t('panel.title')),
            h('p', { className: 'agy-subtitle' }, t('panel.subtitle'))),
          h('div', { className: 'agy-actions' },
            h('button', {
              type: 'button', className: 'agy-icon-button', 'aria-label': t('action.refresh'),
              title: t('action.refresh'), disabled: refreshing, onClick: () => loadSnapshot(),
            }, '↻'))),
        h(Tabs, { tab, onTab: setTab, t }),
        snapshotError && snapshot ? h(Banner, { tone: 'warn' }, t('status.stale') + ': ' + snapshotError) : null,
        actionError ? h(Banner, { tone: 'error' }, t('error.actionFailed') + ': ' + actionError) : null,
        notice ? h(Banner, { tone: 'success' }, notice) : null,
        ['status', 'models', 'workspace', 'diagnostics'].map(id =>
          h('div', {
            key: id, role: 'tabpanel', id: 'agy-panel-' + id,
            'aria-labelledby': 'agy-tab-' + id, hidden: tab !== id, tabIndex: 0,
          }, views[id])))
    }

    return {
      inject: ['slots', 'layout', 'locale', 'remote', 'remote.session', 'sessions', 'uiWorkspace', 'workspaces', 'modelDirectories'],
      apply(ctx) {
        const style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'antigravity-dsh-bridge')
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'dsh-agy: panel styles')

        ctx.effect(() => ctx.locale.register('agy', MESSAGES), 'dsh-agy: locales')
        const t = ctx.locale.bind('agy')

        const loadModels = async () => {
          const result = await withTimeout(ctx.remote.session.modelCatalog(), MODEL_TIMEOUT_MS)
          if (!result.ok) throw new Error(result.error.message)
          return result.value
        }

        const createChat = async ({ workspaceId, model }) => {
          const navigation = ctx.layout.beginNavigation()
          const sessionId = workspaceId
            ? await ctx.uiWorkspace.connectWorkspace(workspaceId)
            : await ctx.sessions.create()
          if (navigation.aborted) return
          const result = await ctx.remote.session.selectModel({ sessionId, provider: 'agy', model })
          if (!result.ok) throw new Error(result.error.message)
          if (navigation.aborted) return
          ctx.uiWorkspace.openSession(sessionId)
          ctx.layout.selectPanel(null)
        }

        ctx.inject(['modelDirectories'], scope => {
          scope.slots.inject('conversation.input.right', () => scope.slots.register({
            name: 'conversation.input.right', id: 'agy-quota', order: 900,
            inject: props => ({
              t,
              directory: scope.modelDirectories.directoryFor(props).store,
              readQuota: () => api('/quota', undefined, 10000),
              openPanel: () => ctx.layout.selectPanel('agy'),
            }),
          }, QuotaPill))
        })

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: PANEL_ID, locale: 'agy',
          inject: () => ({ t, loadModels, createChat }),
        }, Panel))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 11,
          label: () => t('panel.title'),
        }, Icon))
      },
    }
  },
})
