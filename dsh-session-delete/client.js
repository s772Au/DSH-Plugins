window.__ModuleLoader__.load({
  id: '@local/dsh-session-delete',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const DELETE_PATH = '/_dsh/session-delete/delete'
    const NS = 'local.dshSessionDelete'
    // No access policy grants this marker. Owner access answers true for any
    // action; a non-owner's session grants never contain this action, so the
    // delete row stays hidden for viewer Peers that the Host would refuse.
    const OWNER_ONLY_ACCESS_ACTION = '@local/dsh-session-delete#delete'

    const en = {
      'untitled': 'Untitled session',
      'menu.label': 'Delete session',
      'dialog.title': 'Delete session?',
      'dialog.description': '“{title}” will be permanently deleted. This cannot be undone.',
      'dialog.note': 'Conversation history and its sidebar entry are removed. Files the session created, attachments used by other sessions, and forked or child sessions are kept.',
      'dialog.cancel': 'Cancel',
      'dialog.delete': 'Delete session',
      'dialog.deleting': 'Deleting…',
      'dialog.close': 'Close',
      'error.sessionActive': 'Stop this session’s running work before deleting it:',
      'error.sessionBusy': 'This session is still loaded by Harness. Restart DeepSeek Harness, then try again.',
      'error.notFound': 'This session no longer exists. Refresh the page to update the list.',
      'error.unsupportedPersistence': 'This plugin can only delete sessions stored with the JSONL persistence backend.',
      'error.forbidden': 'Only the local owner of DeepSeek Harness can delete sessions.',
      'error.validation': 'The delete request was invalid.',
      'error.persistence': 'Session storage is unavailable right now.',
      'error.network': 'Could not reach DeepSeek Harness. Check that it is running, then try again.',
      'error.unauthorized': 'This page is no longer signed in to Harness. Refresh the page and try again.',
      'error.generic': 'Harness could not delete this session. Try again.',
      'activity.turn': 'A response is still being generated',
      'activity.subagent': 'Subagents are still running',
      'activity.job': 'Background jobs are still running',
      'activity.schedule': 'Scheduled tasks target this session',
      'activity.other': 'Running work',
      'activity.withItems': '{label}: {items}',
      'toast.deleted': 'Session deleted',
      'toast.partial': 'Session deleted, but some navigation or cache cleanup failed. Refresh if it still appears.',
    }

    const zh = {
      'untitled': '未命名会话',
      'menu.label': '删除会话',
      'dialog.title': '删除会话？',
      'dialog.description': '“{title}”将被永久删除，且无法撤销。',
      'dialog.note': '会话记录及其侧边栏条目会被移除。会话创建的文件、其他会话仍在使用的附件、分叉会话和子会话会保留。',
      'dialog.cancel': '取消',
      'dialog.delete': '删除会话',
      'dialog.deleting': '正在删除…',
      'dialog.close': '关闭',
      'error.sessionActive': '请先停止此会话仍在运行的工作，再执行删除：',
      'error.sessionBusy': '此会话仍被 Harness 进程加载。请重启 DeepSeek Harness 后重试。',
      'error.notFound': '此会话已不存在。请刷新页面以更新列表。',
      'error.unsupportedPersistence': '此插件只能删除使用 JSONL 持久化后端存储的会话。',
      'error.forbidden': '只有 DeepSeek Harness 的本地所有者才能删除会话。',
      'error.validation': '删除请求无效。',
      'error.persistence': '会话存储当前不可用。',
      'error.network': '无法连接到 DeepSeek Harness。请确认它仍在运行后重试。',
      'error.unauthorized': '此页面已不再登录 Harness。请刷新页面后重试。',
      'error.generic': 'Harness 无法删除此会话，请重试。',
      'activity.turn': '仍在生成回复',
      'activity.subagent': '子代理仍在运行',
      'activity.job': '后台任务仍在运行',
      'activity.schedule': '有指向此会话的定时任务',
      'activity.other': '仍在运行的工作',
      'activity.withItems': '{label}：{items}',
      'toast.deleted': '会话已删除',
      'toast.partial': '会话已删除，但部分导航或缓存清理失败。如仍显示该会话，请刷新页面。',
    }

    const useSyncExternalStore = React.useSyncExternalStore ?? ((subscribe, getSnapshot) => {
      const [value, setValue] = React.useState(getSnapshot)
      React.useEffect(() => {
        setValue(getSnapshot())
        return subscribe(() => setValue(getSnapshot()))
      }, [subscribe, getSnapshot])
      return value
    })

    // The menu row and the frame-wide dialog are different slot entries; this
    // tiny shared store carries one pending deletion request between them.
    let pendingRequest = null
    let nextRequestKey = 0
    const requestListeners = new Set()
    const requestStore = {
      subscribe(listener) {
        requestListeners.add(listener)
        return () => { requestListeners.delete(listener) }
      },
      getSnapshot() { return pendingRequest },
      open(sessionId, displayTitle, workspaceId) {
        pendingRequest = { key: ++nextRequestKey, sessionId, title: displayTitle, workspaceId }
        for (const listener of [...requestListeners]) listener()
      },
      clear() {
        if (pendingRequest === null) return
        pendingRequest = null
        for (const listener of [...requestListeners]) listener()
      },
    }

    const DIALOG_CSS = `
.dsd-dialog {
  box-sizing: border-box;
  max-width: calc(100vw - 32px);
  max-height: calc(100dvh - 32px);
  margin: auto;
  padding: 0;
  overflow: visible;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  pointer-events: auto;
}
.dsd-dialog::backdrop {
  background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.32));
  backdrop-filter: var(--dsw-mask-blur, blur(6px));
}
.dsd-card {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: min(420px, calc(100vw - 48px));
  max-height: calc(100dvh - 48px);
  overflow-y: auto;
  padding: 0 0 24px;
  border-radius: var(--dsw-radius-panel, 16px);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--dsw-elevation-prominent, 0 8px 32px rgba(0, 0, 0, 0.24));
  color: var(--dsw-alias-label-primary);
}
.dsd-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 22px 24px 12px;
}
.dsd-title {
  margin: 0;
  font-size: 16px;
  line-height: 24px;
  font-weight: 500;
}
.dsd-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.dsd-close:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsd-close:disabled { opacity: 0.4; cursor: not-allowed; }
.dsd-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 0 24px;
}
.dsd-description {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.dsd-note {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.dsd-status {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsd-failure { display: flex; flex-direction: column; gap: 6px; }
.dsd-error {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
}
.dsd-activity {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}
.dsd-activity li { overflow-wrap: anywhere; }
.dsd-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 20px 24px 0;
}
.dsd-button {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 72px;
  height: 36px;
  padding: 0 14px;
  border: 0.5px solid transparent;
  border-radius: var(--dsw-radius-md, 8px);
  background: transparent;
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
  font: inherit;
  font-size: 14px;
  line-height: 22px;
}
.dsd-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsd-button:disabled { opacity: 0.4; cursor: not-allowed; }
.dsd-danger:not(:disabled) { color: var(--dsw-alias-state-error-primary); }
.dsd-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-interactive-bg-hover)); }
@media (prefers-reduced-motion: no-preference) {
  .dsd-card { animation: dsd-dialog-in 160ms ease-out; }
}
@keyframes dsd-dialog-in {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: translateY(0); }
}
`

    function TrashIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
      h('path', { d: 'M2.5 4.2h11' }),
      h('path', { d: 'M6 4.2V2.9c0-.4.3-.7.7-.7h2.6c.4 0 .7.3.7.7v1.3' }),
      h('path', { d: 'M4 4.2l.6 8.3c0 .8.7 1.4 1.5 1.4h3.8c.8 0 1.5-.6 1.5-1.4l.6-8.3' }),
      h('path', { d: 'M6.6 7v4.2M9.4 7v4.2' }))
    }

    function CloseIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        'aria-hidden': true,
      }, h('path', { d: 'M3.5 3.5l9 9M12.5 3.5l-9 9' }))
    }

    function failureMessage(failure, t) {
      switch (failure.code) {
        case 'session-active': return t('error.sessionActive')
        case 'session-busy': return t('error.sessionBusy')
        case 'not-found': return t('error.notFound')
        case 'unsupported-persistence': return t('error.unsupportedPersistence')
        case 'forbidden': return t('error.forbidden')
        case 'invalid-request': return t('error.validation')
        case 'persistence-unavailable': return t('error.persistence')
        case 'network': return t('error.network')
        case 'unauthorized': return t('error.unauthorized')
        default: return t('error.generic')
      }
    }

    function activityLines(activity, t) {
      return activity.map((entry) => {
        const kind = entry?.kind
        const baseKey = kind === 'turn' || kind === 'subagent' || kind === 'job' || kind === 'schedule'
          ? `activity.${kind}`
          : 'activity.other'
        const base = t(baseKey)
        const items = Array.isArray(entry?.items) ? entry.items : []
        const labels = items
          .map(item => (typeof item?.label === 'string' && item.label) || (typeof item?.id === 'string' && item.id) || '')
          .filter(Boolean)
        return labels.length > 0 ? t('activity.withItems', { label: base, items: labels.join(', ') }) : base
      }).filter(line => typeof line === 'string' && line.length > 0)
    }

    function selectionMentionsSession(raw, sessionId) {
      if (typeof raw !== 'string' || raw.length === 0) return false
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        return raw === sessionId
      }
      const stack = [parsed]
      while (stack.length > 0) {
        const value = stack.pop()
        if (typeof value === 'string') {
          if (value === sessionId) return true
          continue
        }
        if (value !== null && typeof value === 'object') {
          for (const child of Object.values(value)) stack.push(child)
        }
      }
      return false
    }

    function workspaceOfSession(ctx, sessionId) {
      try {
        const snapshot = ctx.get('workspaces')?.list?.getSnapshot?.()
        return snapshot?.items?.find(item => item?.sessionIds?.includes(sessionId))?.workspaceId
      } catch {
        return undefined
      }
    }

    function FailureMessage({ failure, t }) {
      const lines = failure.code === 'session-active' && Array.isArray(failure.activity)
        ? activityLines(failure.activity, t)
        : []
      return h('div', { className: 'dsd-failure', role: 'alert' },
        h('p', { className: 'dsd-error' }, failureMessage(failure, t)),
        lines.length > 0 && h('ul', { className: 'dsd-activity' },
          lines.map((line, index) => h('li', { key: index }, line))))
    }

    async function requestDelete(sessionId, signal) {
      const carrier = globalThis.__DSH_TRANSPORT__?.fetch
      const send = carrier ?? ((input, init) => globalThis.fetch(input, init))
      let response
      try {
        response = await send(new URL(DELETE_PATH, document.baseURI), {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ sessionId }),
          signal,
        })
      } catch (error) {
        if (signal.aborted) return { ok: false, code: 'aborted' }
        return { ok: false, code: 'network', message: String(error?.message ?? error) }
      }
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (response.ok && payload?.ok === true) return { ok: true, value: payload }
      const code = typeof payload?.code === 'string'
        ? payload.code
        : response.status === 401 ? 'unauthorized' : 'http-error'
      return {
        ok: false,
        code,
        status: response.status,
        message: typeof payload?.message === 'string' ? payload.message : `HTTP ${response.status}`,
        activity: Array.isArray(payload?.activity) ? payload.activity : undefined,
      }
    }

    function DeleteDialog({ request, t, onClose, onDeleted }) {
      const [busy, setBusy] = React.useState(false)
      const [failure, setFailure] = React.useState(null)
      const dialogRef = React.useRef(null)
      const cancelRef = React.useRef(null)
      const controllerRef = React.useRef(null)
      const mountedRef = React.useRef(true)
      const previousFocusRef = React.useRef(null)
      const closingRef = React.useRef(false)
      const titleId = React.useId()
      const descriptionId = React.useId()
      const useLayoutEffect = React.useLayoutEffect ?? React.useEffect

      useLayoutEffect(() => {
        previousFocusRef.current = document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null
        const dialog = dialogRef.current
        if (dialog !== null && !dialog.open) {
          try {
            dialog.showModal()
          } catch (error) {
            console.warn('session-delete: showModal failed', error)
          }
        }
        cancelRef.current?.focus()
        return () => {
          mountedRef.current = false
          controllerRef.current?.abort()
          const current = dialogRef.current
          if (current !== null && current.open) {
            try { current.close() } catch { /* already detached */ }
          }
        }
      }, [])

      const restoreFocus = () => {
        const previous = previousFocusRef.current
        if (!(previous instanceof HTMLElement) || !previous.isConnected) return
        try {
          previous.focus({ preventScroll: true })
        } catch {
          try { previous.focus() } catch { /* focus target is gone */ }
        }
      }

      const finish = (restore) => {
        if (closingRef.current) return
        closingRef.current = true
        const dialog = dialogRef.current
        if (dialog !== null && dialog.open) {
          try { dialog.close() } catch { /* generic close fallback */ }
        }
        if (restore) restoreFocus()
      }

      const close = () => {
        if (busy) return
        finish(true)
        onClose()
      }

      const confirm = async () => {
        if (busy) return
        setBusy(true)
        setFailure(null)
        const controller = new AbortController()
        controllerRef.current = controller
        const result = await requestDelete(request.sessionId, controller.signal)
        if (!mountedRef.current) return
        controllerRef.current = null
        if (result.ok) {
          const warnings = Array.isArray(result.value?.warnings) ? result.value.warnings : []
          finish(true)
          onDeleted(request, warnings)
          return
        }
        if (result.code !== 'aborted') {
          setFailure(result)
          console.warn('session-delete: delete failed', result.code, result.message ?? '')
        }
        setBusy(false)
      }

      const title = request.title || t('untitled')
      return h('dialog', {
        ref: dialogRef,
        className: 'dsd-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': titleId,
        'aria-describedby': descriptionId,
        'aria-busy': busy ? 'true' : undefined,
        onCancel: (event) => {
          event.preventDefault()
          if (!busy) close()
        },
        onClick: (event) => {
          const dialog = dialogRef.current
          if (dialog === null || event.target !== dialog || busy) return
          const rect = dialog.getBoundingClientRect()
          const inside = event.clientX >= rect.left && event.clientX <= rect.right
            && event.clientY >= rect.top && event.clientY <= rect.bottom
          if (!inside) close()
        },
      },
      h('style', { key: 'styles' }, DIALOG_CSS),
      h('div', { key: 'card', className: 'dsd-card' },
        h('div', { className: 'dsd-header' },
          h('h2', { id: titleId, className: 'dsd-title' }, t('dialog.title')),
          h('button', {
            type: 'button',
            className: 'dsd-close',
            'aria-label': t('dialog.close'),
            disabled: busy,
            onClick: close,
          }, h(CloseIcon))),
        h('div', { className: 'dsd-body' },
          h('p', { id: descriptionId, className: 'dsd-description' }, t('dialog.description', { title })),
          h('p', { className: 'dsd-note' }, t('dialog.note')),
          busy && h('div', { className: 'dsd-status', role: 'status' }, t('dialog.deleting')),
          failure !== null && h(FailureMessage, { failure, t })),
        h('div', { className: 'dsd-footer' },
          h('button', {
            type: 'button',
            className: 'dsd-button',
            disabled: busy,
            ref: cancelRef,
            onClick: close,
          }, t('dialog.cancel')),
          h('button', {
            type: 'button',
            className: 'dsd-button dsd-danger',
            disabled: busy,
            onClick: confirm,
          }, t('dialog.delete')))))
    }

    function SessionDeleteOverlay({ t, startNewSession, notify }) {
      const request = useSyncExternalStore(requestStore.subscribe, requestStore.getSnapshot)

      React.useEffect(() => () => {
        requestStore.clear()
      }, [])

      const handleDeleted = (deleted, warnings) => {
        requestStore.clear()
        const partial = Array.isArray(warnings) && warnings.length > 0
        if (partial) console.warn('session-delete: cleanup warnings', warnings)
        if (typeof notify === 'function') {
          try {
            notify(partial ? t('toast.partial') : t('toast.deleted'), !partial)
          } catch (error) {
            console.warn('session-delete: showing the result failed', error)
          }
        }
        let wasCurrent = false
        try {
          wasCurrent = selectionMentionsSession(
            globalThis.localStorage?.getItem('dsh.sessions.current'),
            deleted.sessionId,
          )
        } catch {
          wasCurrent = false
        }
        if (wasCurrent) {
          // The deleted row was the open conversation. Move off the dead
          // selection so the main view does not keep rendering a removed Session.
          try {
            startNewSession(deleted.workspaceId)
          } catch (error) {
            console.warn('session-delete: starting a fresh session failed', error)
          }
        }
      }

      return h(React.Fragment, null,
        h('style', { key: 'styles' }, DIALOG_CSS),
        request !== null && h(DeleteDialog, {
          key: request.key,
          request,
          t,
          onClose: () => { requestStore.clear() },
          onDeleted: handleDeleted,
        }))
    }

    return {
      inject: ['slots', 'locale', 'contextMenus', 'remoteAccess'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'session-delete: dictionaries')
        ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
          name: 'contextMenu.icon',
          key: 'session.delete',
        }, TrashIcon))
        ctx.effect(() => ctx.contextMenus.register({
          id: 'session.delete',
          target: 'session',
          order: 400,
          observe: (target) => [
            ctx.locale,
            ctx.remoteAccess.source('session', target.sessionId, OWNER_ONLY_ACCESS_ACTION),
          ],
          resolve: (target) => {
            if (!ctx.remoteAccess.source('session', target.sessionId, OWNER_ONLY_ACCESS_ACTION).getSnapshot()) {
              return []
            }
            return [{
              id: 'delete',
              label: ctx.locale.bind(NS)('menu.label'),
              icon: { key: 'session.delete' },
              danger: true,
              run: () => {
                requestStore.open(
                  target.sessionId,
                  target.displayTitle,
                  workspaceOfSession(ctx, target.sessionId),
                )
              },
            }]
          },
        }), 'session-delete: session menu action')
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'session-delete-dialog',
          order: 900,
          locale: NS,
          inject: () => ({
            startNewSession: (workspaceId) => {
              const uiWorkspace = ctx.get('uiWorkspace')
              if (uiWorkspace === undefined) {
                console.warn('session-delete: uiWorkspace is unavailable')
                return
              }
              uiWorkspace.startSession(workspaceId)
            },
            notify: (text, success) => {
              ctx.contextMenus.notify(text, success)
            },
          }),
        }, SessionDeleteOverlay))
      },
    }
  },
})
