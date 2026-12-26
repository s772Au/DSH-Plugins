window.__ModuleLoader__.load({
  id: '@local/dsh-session-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const API_PATH = '/_dsh/session-bridge/channels'
    const NS = 'local.dshSessionBridge'
    const PANEL_ID = 'session-bridge'
    const NODE_KIND = 'session-bridge'
    const EMPTY = Object.freeze([])
    const EMPTY_FACTS = Object.freeze({})

    const en = {
      'panel': 'Bridge',
      'title': 'Session bridge',
      'subtitle': 'Linked channels: {count}. Both ends of a channel can message each other.',
      'form.endA': 'Conversation A',
      'form.endB': 'Conversation B',
      'form.sender': 'Sender',
      'form.receiver': 'Receiver',
      'form.choose': 'Choose a conversation…',
      'form.twoWay': 'Two-way (both ends can send)',
      'form.hint': 'Two-way: both ends can send. One-way: only the sender can.',
      'form.exists': 'These conversations already have a channel; creating it again changes it to the chosen direction.',
      'form.needSessions': 'At least two available conversations are needed to create a channel.',
      'action.create': 'Create channel',
      'action.creating': 'Creating…',
      'action.refresh': 'Refresh',
      'action.remove': 'Remove',
      'action.removing': 'Removing…',
      'action.removeAria': 'Remove the channel between {a} and {b}',
      'empty': 'No channels yet.',
      'loading': 'Loading…',
      'notice.created': 'Channel created.',
      'notice.changed': 'Channel direction changed.',
      'notice.removed': 'Channel removed.',
      'error.load': 'Could not load channels: {message}',
      'error.create': 'Could not create the channel: {message}',
      'error.remove': 'Could not remove the channel: {message}',
      'error.needTwo': 'Choose two different conversations.',
      'error.notFound': 'that conversation no longer exists',
      'error.invalid': 'a channel needs two different conversations',
      'error.forbidden': 'only the local owner can manage channels',
      'error.unauthorized': 'this page is no longer signed in',
      'error.network': 'DeepSeek Harness is unreachable',
      'error.generic': 'the operation failed, please retry',
      'untitled': 'Untitled conversation',
      'sender.from': 'From conversation',
      'form.crossWorkspace': 'These conversations work in different directories.',
      'list.crossWorkspace': 'Different directories',
      'mailbox.unread': '{count} unread mailbox messages',
      'kind.request': 'Request',
      'kind.notify': 'Notice',
      'kind.reply': 'Reply',
      'kind.none': 'Message',
      'label.replyTo': 'answers',
    }

    const zh = {
      'panel': 'Bridge',
      'title': '会话桥',
      'subtitle': '已建立 {count} 条信道。信道两端的会话可以互相发消息。',
      'form.endA': '会话 A',
      'form.endB': '会话 B',
      'form.sender': '发送方',
      'form.receiver': '接收方',
      'form.choose': '选择会话…',
      'form.twoWay': '双向（两端都能发送）',
      'form.hint': '双向：两端都能发送。单向：只有发送方能发。',
      'form.exists': '这两个会话之间已有信道；重新建立会改成所选方向。',
      'form.needSessions': '至少需要两个可用会话才能建立信道。',
      'action.create': '建立信道',
      'action.creating': '正在建立…',
      'action.refresh': '刷新',
      'action.remove': '取消',
      'action.removing': '正在取消…',
      'action.removeAria': '取消 {a} 与 {b} 之间的信道',
      'empty': '还没有信道。',
      'loading': '正在加载…',
      'notice.created': '信道已建立。',
      'notice.changed': '信道方向已修改。',
      'notice.removed': '信道已取消。',
      'error.load': '无法加载信道：{message}',
      'error.create': '无法建立信道：{message}',
      'error.remove': '无法取消信道：{message}',
      'error.needTwo': '请选择两个不同的会话。',
      'error.notFound': '该会话已不存在',
      'error.invalid': '信道需要两个不同的会话',
      'error.forbidden': '只有本机所有者可以管理信道',
      'error.unauthorized': '页面登录已失效，请刷新',
      'error.network': '无法连接到 DeepSeek Harness',
      'error.generic': '操作失败，请重试',
      'untitled': '未命名会话',
      'sender.from': '来自会话',
      'form.crossWorkspace': '这两个会话的工作目录不同。',
      'list.crossWorkspace': '跨工作区',
      'mailbox.unread': '{count} 条未读的信箱消息',
      'kind.request': '请求',
      'kind.notify': '通知',
      'kind.reply': '回复',
      'kind.none': '消息',
      'label.replyTo': '回复',
    }

    const ERROR_REASONS = {
      'not-found': 'error.notFound',
      invalid: 'error.invalid',
      forbidden: 'error.forbidden',
      unauthorized: 'error.unauthorized',
      network: 'error.network',
    }

    const CSS = `
.dsb-page { box-sizing: border-box; height: 100%; overflow: auto; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; }
.dsb-content { box-sizing: border-box; max-width: 980px; margin: 0 auto; padding: calc(var(--dsh-frame-top-clearance, 0px) + 24px) 24px 64px; }
.dsb-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.dsb-title { margin: 0; font-size: 20px; line-height: 28px; font-weight: 600; }
.dsb-subtitle { margin: 2px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dsb-button { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 36px; padding: 0 14px; border: 0.5px solid transparent; border-radius: var(--dsw-radius-md, 8px); background: transparent; box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 22px; white-space: nowrap; cursor: pointer; }
@media (hover: hover) { .dsb-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); } }
.dsb-button:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active); }
.dsb-button:disabled { opacity: 0.4; cursor: not-allowed; }
.dsb-button-primary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); box-shadow: none; }
@media (hover: hover) { .dsb-button-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); } }
.dsb-button-danger { color: var(--dsw-alias-state-error-primary); }
.dsb-button-sm { height: 28px; padding: 0 10px; font-size: 12px; line-height: 18px; border-radius: var(--dsw-radius-sm, 6px); }
.dsb-button:focus-visible, .dsb-select:focus-visible, .dsb-checkbox input:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dsb-form { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); align-items: end; gap: 12px; margin-top: 16px; padding: 16px; border-radius: var(--dsw-radius-xl, 20px); background: var(--dsw-alias-bg-layer-1); box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l1); }
.dsb-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsb-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dsb-select { box-sizing: border-box; width: 100%; height: 36px; padding: 0 8px; border: 0.5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2)); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; }
.dsb-arrow { align-self: end; height: 36px; line-height: 36px; color: var(--dsw-alias-label-secondary); font-size: 16px; }
.dsb-form-footer { grid-column: 1 / -1; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.dsb-checkbox { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; line-height: 20px; cursor: pointer; }
.dsb-hint { margin: 8px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dsb-hint-warn { color: var(--dsw-alias-state-warn-primary); }
.dsb-notice { margin-top: 12px; padding: 10px 12px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1); box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l1); font-size: 13px; line-height: 20px; overflow-wrap: anywhere; }
.dsb-notice-error { color: var(--dsw-alias-state-error-primary); }
.dsb-notice-success { color: var(--dsw-alias-state-success-primary); }
.dsb-list { margin-top: 16px; border-radius: var(--dsw-radius-xl, 20px); background: var(--dsw-alias-bg-layer-1); box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l1); overflow: hidden; }
.dsb-rows { list-style: none; margin: 0; padding: 0; }
.dsb-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 16px; }
.dsb-row + .dsb-row { border-top: 0.5px solid var(--dsw-alias-border-l1); }
.dsb-ends { display: flex; align-items: center; gap: 10px; min-width: 0; flex-wrap: wrap; }
.dsb-pair { display: inline-flex; align-items: center; gap: 10px; min-width: 0; }
.dsb-end { display: flex; flex-direction: column; min-width: 0; }
.dsb-end-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; line-height: 20px; }
.dsb-id { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); user-select: all; overflow-wrap: anywhere; }
.dsb-empty { margin-top: 16px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
@media (max-width: 640px) { .dsb-form { grid-template-columns: minmax(0, 1fr); } .dsb-arrow { display: none; } }
.dsb-message { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
.dsb-cwd { max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dsb-chip { flex: none; display: inline-flex; align-items: center; height: 20px; padding: 0 8px; border-radius: 10px; background: var(--dsw-alias-bg-layer-1); box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l1); font-size: 12px; line-height: 20px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dsb-chip-warn { color: var(--dsw-alias-state-warn-primary); }
.dsb-side { display: flex; flex-direction: column; gap: 6px; min-width: 0; flex: 1 1 auto; }
.dsb-unread { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.dsb-unread-row { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: 12px; line-height: 20px; }
.dsb-unread-arrow { flex: none; color: var(--dsw-alias-label-secondary); }
.dsb-unread-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsb-sender { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 2px 6px; max-width: min(100%, 520px); min-width: 0; color: var(--dsw-alias-label-secondary); font-size: var(--dsh-content-font-size-secondary, 13px); line-height: calc(18px + var(--dsh-content-font-delta-secondary, 0px)); }
.dsb-sender-icon { flex: none; width: 14px; height: 14px; }
.dsb-sender-label { flex: none; }
.dsb-sender-title { flex: 0 1 auto; max-width: 240px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); font-weight: 500; }
.dsb-sender-id { flex: 0 1 auto; min-width: 0; padding: 0 6px; border-radius: 6px; background: var(--dsw-alias-bg-layer-1); box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l1); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; font-size: 12px; user-select: all; overflow-wrap: anywhere; }
.dsb-bubble-text { white-space: pre-wrap; overflow-wrap: anywhere; }
`

    const send = globalThis.__DSH_TRANSPORT__?.fetch ?? ((input, init) => globalThis.fetch(input, init))

    async function call(action, payload, signal) {
      let response
      try {
        response = await send(new URL(API_PATH, document.baseURI), {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ action, ...payload }),
          signal,
        })
      } catch (error) {
        if (signal?.aborted === true) return { ok: false, code: 'aborted' }
        let detail
        try {
          detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        } catch {
          detail = 'unknown error'
        }
        console.error('[session-bridge] request failed:', error)
        return { ok: false, code: 'network', detail }
      }
      let data = null
      try {
        data = await response.json()
      } catch {
        data = null
      }
      if (response.ok && data?.ok === true) return { ok: true, value: data }
      return {
        ok: false,
        code: typeof data?.code === 'string' ? data.code : response.status === 401 ? 'unauthorized' : 'http-error',
      }
    }

    /** Stand-in for a selector hook the host did not supply. */
    function useNothing() {
      return undefined
    }

    /** Key of the channel between two conversations, independent of direction. */
    function pairKey(left, right) {
      return left < right ? `${left}|${right}` : `${right}|${left}`
    }

    /** The label a labelled message shows the model in front of its text. */
    const META_LINE = /^\[session-bridge kind=(request|notify|reply) id=([A-Za-z0-9_-]+)(?: reply_to=([A-Za-z0-9_-]+))?\] ?/u

    /** Whether two working directories name the same directory, as far as the browser can tell. */
    function sameDirectory(left, right) {
      const windows = cwd => /^[A-Za-z]:[\\/]|^\\\\/u.test(cwd)
      const normalize = (cwd) => {
        const trimmed = cwd.replace(/[\\/]+$/u, '')
        return windows(trimmed) ? trimmed.replace(/\\/gu, '/').toLowerCase() : trimmed
      }
      return normalize(left) === normalize(right)
    }

    /** The working directory one session row was created in. */
    function rowCwd(row) {
      return typeof row?.cwd === 'string' ? row.cwd : ''
    }

    /** Localized reason for one failed call. */
    function errorReason(result, t) {
      const reason = t(ERROR_REASONS[result.code] ?? 'error.generic')
      return typeof result.detail === 'string' && result.detail.length > 0 && result.code === 'network'
        ? `${reason} (${result.detail})`
        : reason
    }

    /**
     * Chat rows for messages another agent sent: this Definition claims every
     * relayed user message, so the host's collapsed context row never stands in
     * for it, and the node below shows who sent the message and what it said.
     */
    const bridgeMessageDefinition = {
      kind: 'session-bridge-message',
      target: 'chat',
      match: {
        'user/message': event => {
          if (event.surfaceOp !== 'append') return null
          const source = event.data?.source
          if (source === null || typeof source !== 'object' || source.kind !== 'agent-message') return null
          if (typeof source.senderSessionId !== 'string' || source.senderSessionId === '') return null
          return { id: String(event.data.id), role: 'start', exclusive: true }
        },
      },
      start(_context, match) {
        const event = match.event
        return {
          seq: event.seq,
          time: event.time,
          senderSessionId: event.data.source.senderSessionId,
          bridge: event.data.source.bridge ?? null,
          content: Array.isArray(event.data.content) ? event.data.content : EMPTY,
        }
      },
      update: context => context.state,
      buildViewNode(context) {
        if (context.state === undefined) return null
        return {
          key: context.key,
          kind: NODE_KIND,
          id: context.id,
          target: 'chat',
          anchorSeq: context.state.seq,
          location: context.start?.location ?? context.matches[0]?.location ?? { kind: 'unresolved' },
          visibility: 'visible',
          groupTree: 'input',
          data: context.state,
        }
      },
    }

    /** The body of one relayed message, without the sender line the model reads. */
    function messageBody(content, senderId) {
      const blocks = Array.isArray(content) ? content : EMPTY
      const text = blocks
        .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('')
      const prefix = `Session ${senderId} sent a message: `
      const body = text.startsWith(prefix) ? text.slice(prefix.length) : text
      const meta = META_LINE.exec(body)
      return {
        text: meta === null ? body : body.slice(meta[0].length),
        extraBlocks: blocks.filter(block => block === null || typeof block !== 'object' || block.type !== 'text'),
      }
    }

    /** One relayed message: the sending conversation above the bubble that holds its text. */
    function BridgeMessageNodeView(props) {
      const { node, t } = props
      const data = node.data
      const senderId = data.senderSessionId
      const bridge = data.bridge !== null && typeof data.bridge === 'object' ? data.bridge : null
      const useSessionList = typeof props.useSessions === 'function' ? props.useSessions : useNothing
      const title = useSessionList(state => state?.byId?.[senderId]?.displayTitle)
      const body = useMemo(() => messageBody(data.content, senderId), [data.content, senderId])
      const content = useMemo(
        () => ({ text: body.text, attachments: EMPTY, extraBlocks: body.extraBlocks }),
        [body],
      )
      let bubble = h('div', { className: 'dsb-bubble-text' }, body.text)
      if (typeof props.renderFactorySlot === 'function') {
        try {
          bubble = props.renderFactorySlot('conversation.chat.user.content', {
            content,
            loadImage: props.loadImage,
            facts: EMPTY_FACTS,
            interactive: false,
          })
        } catch {
          // A host without the user-content Factory keeps the plain-text bubble.
        }
      }
      return h('div', { className: 'dsb-message', 'data-session-bridge-sender': senderId },
        h('div', { className: 'dsb-sender' },
          h('svg', {
            className: 'dsb-sender-icon',
            viewBox: '0 0 16 16',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.4,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
          },
          h('path', { d: 'M2.5 3.5h11v7.5h-6l-3 2.5v-2.5h-2z' }),
          h('path', { d: 'M5.5 6.5h5M5.5 8.7h3.2' })),
          h('span', { className: 'dsb-sender-label' }, t('sender.from')),
          title && title !== senderId ? h('span', { className: 'dsb-sender-title', title }, title) : null,
          h('code', { className: 'dsb-sender-id' }, senderId),
          bridge && h('span', { className: 'dsb-chip' }, t(`kind.${bridge.kind}`)),
          bridge && h('code', { className: 'dsb-sender-id' }, bridge.messageId),
          bridge && bridge.replyTo && h('span', { className: 'dsb-sender-label' }, t('label.replyTo')),
          bridge && bridge.replyTo && h('code', { className: 'dsb-sender-id' }, bridge.replyTo)),
        bubble)
    }

    /** The sidebar launcher glyph of the Bridge panel. */
    function PanelIcon({ size }) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.3,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M3.5 6h6a1 1 0 0 1 1 1v3.5a1 1 0 0 1-1 1H6l-2.5 2v-2a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Z' }),
      h('path', { d: 'M6 6V4.5a1 1 0 0 1 1-1h5.5a1 1 0 0 1 1 1V8a1 1 0 0 1-1 1h-1' }))
    }

    function endView(channel, side, t) {
      const id = channel[side]
      const title = channel[`${side}Title`]
      const cwd = channel[`${side}Cwd`]
      return h('span', { className: 'dsb-end' },
        h('span', { className: 'dsb-end-title', title: title || undefined }, title || t('untitled')),
        h('code', { className: 'dsb-id' }, id),
        typeof cwd === 'string' && cwd !== '' ? h('span', { className: 'dsb-cwd', title: cwd }, cwd) : null)
    }

    /** Channel list and creation form. */
    function BridgePage(props) {
      const { t } = props
      const useSessionList = typeof props.useSessions === 'function' ? props.useSessions : useNothing
      const useWorkspaceList = typeof props.useWorkspaces === 'function' ? props.useWorkspaces : useNothing
      const ids = useSessionList(state => state?.ids)
      const byId = useSessionList(state => state?.byId)
      const archived = useWorkspaceList(state => state?.archivedSessionIds)
      const [channels, setChannels] = useState(EMPTY)
      const [mailbox, setMailbox] = useState(EMPTY)
      const [status, setStatus] = useState('loading')
      const [failure, setFailure] = useState(null)
      const [notice, setNotice] = useState(null)
      const [busy, setBusy] = useState(null)
      const [from, setFrom] = useState('')
      const [to, setTo] = useState('')
      const [twoWay, setTwoWay] = useState(true)
      const mountedRef = useRef(true)
      const controllerRef = useRef(null)

      const options = useMemo(
        () => (ids ?? EMPTY)
          .map(id => byId?.[id])
          .filter(row => row !== undefined && row.origin !== 'subagent' && !(archived ?? EMPTY).includes(row.id)),
        [ids, byId, archived],
      )

      const load = useCallback(async () => {
        controllerRef.current?.abort()
        const controller = new AbortController()
        controllerRef.current = controller
        const result = await call('list', {}, controller.signal)
        if (!mountedRef.current || controller.signal.aborted) return
        if (result.ok) {
          setChannels(Array.isArray(result.value.channels) ? result.value.channels : EMPTY)
          setMailbox(Array.isArray(result.value.mailbox) ? result.value.mailbox : EMPTY)
          setFailure(null)
          setStatus('ready')
          return
        }
        setFailure(result)
        setStatus('error')
      }, [])

      useEffect(() => {
        mountedRef.current = true
        void load()
        return () => {
          mountedRef.current = false
          controllerRef.current?.abort()
        }
      }, [load])

      const mutate = useCallback(async (action, payload, failureKey, successKey) => {
        setBusy(action)
        setNotice(null)
        const result = await call(action, payload)
        if (!mountedRef.current) return
        setBusy(null)
        if (!result.ok) {
          setNotice({ tone: 'error', text: t(failureKey, { message: errorReason(result, t) }) })
          return
        }
        setNotice({ tone: 'success', text: t(successKey) })
        await load()
      }, [load, t])

      const existing = channels.find(channel => pairKey(channel.from, channel.to) === pairKey(from, to))
      const fromCwd = rowCwd(byId?.[from])
      const toCwd = rowCwd(byId?.[to])
      const selectedCross = from !== '' && to !== '' && from !== to
        && fromCwd !== '' && toCwd !== '' && !sameDirectory(fromCwd, toCwd)

      const create = useCallback(() => {
        if (from === '' || to === '' || from === to) {
          setNotice({ tone: 'error', text: t('error.needTwo') })
          return
        }
        const already = channels.some(channel => pairKey(channel.from, channel.to) === pairKey(from, to))
        void mutate('create', { from, to, twoWay }, 'error.create', already ? 'notice.changed' : 'notice.created')
      }, [from, to, twoWay, channels, mutate, t])

      const remove = useCallback((channel) => {
        void mutate('remove', { from: channel.from, to: channel.to }, 'error.remove', 'notice.removed')
      }, [mutate])

      const select = (label, value, onChange) => h('label', { className: 'dsb-field' },
        h('span', { className: 'dsb-label' }, label),
        h('select', {
          className: 'dsb-select',
          value,
          onChange: event => onChange(event.target.value),
        },
        h('option', { value: '' }, t('form.choose')),
        options.map(row => h('option', { key: row.id, value: row.id }, `${row.displayTitle} · ${row.id}${rowCwd(row) === '' ? '' : ` · ${rowCwd(row)}`}`))))

      const loading = status === 'loading' && channels.length === 0

      return h('section', { className: 'dsb-page', 'aria-label': t('title') },
        h('div', { className: 'dsb-content' },
          h('header', { className: 'dsb-header' },
            h('div', null,
              h('h1', { className: 'dsb-title' }, t('title')),
              h('p', { className: 'dsb-subtitle' }, loading ? t('loading') : t('subtitle', { count: channels.length }))),
            h('button', {
              type: 'button',
              className: 'dsb-button',
              disabled: loading,
              onClick: () => { void load() },
            }, t('action.refresh'))),
          h('div', { className: 'dsb-form' },
            select(twoWay ? t('form.endA') : t('form.sender'), from, setFrom),
            h('span', { className: 'dsb-arrow', 'aria-hidden': 'true' }, twoWay ? '⇄' : '→'),
            select(twoWay ? t('form.endB') : t('form.receiver'), to, setTo),
            h('div', { className: 'dsb-form-footer' },
              h('label', { className: 'dsb-checkbox' },
                h('input', {
                  type: 'checkbox',
                  checked: twoWay,
                  onChange: event => setTwoWay(event.target.checked),
                }),
                t('form.twoWay')),
              h('button', {
                type: 'button',
                className: 'dsb-button dsb-button-primary',
                disabled: busy !== null || options.length < 2,
                onClick: create,
              }, busy === 'create' ? t('action.creating') : t('action.create')))),
          h('p', { className: 'dsb-hint' }, t('form.hint')),
          selectedCross && h('p', { className: 'dsb-hint dsb-hint-warn' }, t('form.crossWorkspace')),
          existing !== undefined && h('p', { className: 'dsb-hint dsb-hint-warn' }, t('form.exists')),
          options.length < 2 && h('p', { className: 'dsb-hint' }, t('form.needSessions')),
          notice && h('p', {
            className: `dsb-notice ${notice.tone === 'error' ? 'dsb-notice-error' : 'dsb-notice-success'}`,
            role: notice.tone === 'error' ? 'alert' : 'status',
          }, notice.text),
          loading && h('p', { className: 'dsb-empty', role: 'status' }, t('loading')),
          status === 'error' && h('p', { className: 'dsb-notice dsb-notice-error', role: 'alert' },
            t('error.load', { message: errorReason(failure ?? { code: 'unknown' }, t) })),
          status === 'ready' && channels.length === 0 && h('p', { className: 'dsb-empty' }, t('empty')),
          channels.length > 0 && h('div', { className: 'dsb-list' },
            h('ul', { className: 'dsb-rows' },
              channels.map((channel) => {
                const unread = mailbox.filter(entry => pairKey(entry.from, entry.to) === pairKey(channel.from, channel.to))
                return h('li', { key: channel.key, className: 'dsb-row' },
                  h('div', { className: 'dsb-side' },
                    h('div', { className: 'dsb-ends' },
                      h('span', { className: 'dsb-pair' },
                        endView(channel, 'from', t),
                        h('span', { className: 'dsb-arrow', 'aria-hidden': 'true' }, channel.twoWay ? '⇄' : '→'),
                        endView(channel, 'to', t)),
                      channel.crossWorkspace === true && h('span', { className: 'dsb-chip dsb-chip-warn' }, t('list.crossWorkspace'))),
                    unread.length > 0 && h('ul', { className: 'dsb-unread', 'aria-label': t('mailbox.unread', { count: unread.length }) },
                      unread.map(entry => h('li', { key: entry.id, className: 'dsb-unread-row' },
                        h('span', { className: 'dsb-chip' }, t(`kind.${entry.kind ?? 'none'}`)),
                        h('span', { className: 'dsb-unread-arrow', 'aria-hidden': 'true' }, entry.from === channel.from ? '→' : '←'),
                        h('span', { className: 'dsb-unread-text', title: entry.text }, entry.text))))),
                  h('button', {
                    type: 'button',
                    className: 'dsb-button dsb-button-sm dsb-button-danger',
                    disabled: busy !== null,
                    'aria-label': t('action.removeAria', {
                      a: channel.fromTitle || channel.from,
                      b: channel.toTitle || channel.to,
                    }),
                    onClick: () => remove(channel),
                  }, busy === 'remove' ? t('action.removing') : t('action.remove')))
              })))))
    }

    return {
      inject: ['slots', 'locale', 'uiConversation'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'session-bridge: dictionaries')
        const translate = ctx.locale.bind(NS)
        ctx.effect(() => {
          const style = document.createElement('style')
          style.textContent = CSS
          document.head.appendChild(style)
          return () => { style.remove() }
        }, 'session-bridge: styles')
        ctx.effect(
          () => ctx.uiConversation.events.register(bridgeMessageDefinition),
          'session-bridge: relayed message rows',
        )
        ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
          name: 'conversation.chat.node',
          key: NODE_KIND,
          locale: NS,
        }, props => h(BridgeMessageNodeView, { ...props, t: props.t ?? translate })))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 35,
          locale: NS,
          label: () => translate('panel'),
        }, PanelIcon))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
        }, BridgePage))
      },
    }
  },
})
