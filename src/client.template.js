window.__ModuleLoader__.load({
  id: 'antigravity-dsh-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React
    const MESSAGES = __AGY_MESSAGES__
    const CSS = __AGY_CSS__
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
