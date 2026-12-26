/**
 * Client half of the default reasoning effort bundle.
 *
 * DSH's model picker shows "Default" whenever a model advertises no default
 * effort and the request does not name an effort. The pi-ai adapter already
 * owns a native, live provider default (`providers.<route>.reasoning`): it is
 * published as the model's defaultEffort and applied to every call that
 * omits an effort, including delegated children. This plugin exposes that
 * native setting as one simple card in Settings → Models.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-default-reasoning-effort',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } = React

    const NS = 'local.defaultReasoningEffort'
    const SETTINGS_NS = 'llm-pi-ai'
    const LEVEL_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

    const zh = {
      title: '默认思考强度',
      description: '未单独指定思考强度时使用的档位。选择后会写入支持该档位的 pi-ai 提供方；模型菜单显示实际档位名，子代理也会使用它。',
      pickLabel: '默认档位',
      placeholder: '选择档位…',
      resetOption: '未指定（恢复提供方默认）',
      apply: '应用',
      applying: '正在应用…',
      loading: '正在读取模型与设置…',
      unavailable: '当前配置未提供 pi-ai 提供方设置。',
      catalogError: '暂时无法读取模型目录。',
      retry: '重试',
      readOnly: '当前设置是只读的，无法修改。',
      noProviders: '尚未配置 pi-ai 提供方。',
      current: '当前使用情况',
      unset: '未指定',
      separator: '、',
      applied: '已应用 {level}：{names}。',
      cleared: '已清除 {names} 的默认档位，恢复为未指定。',
      already: '以上提供方已经是 {level}，无需更改。',
      skipped: '已跳过：{names}（未公布推理强度、模型不支持 {level} 或暂不可用）。',
      nothingToApply: '当前没有可应用该档位的提供方。',
      saveFailed: '保存失败：设置可能已被其他操作修改，请重试。',
      saveError: '保存失败：{message}',
      note: '从下一次请求开始生效；运行中的步骤保持原设置。',
    }

    const en = {
      title: 'Default reasoning effort',
      description: 'Used when a call does not name a reasoning effort. The choice is saved to each capable pi-ai provider, so the model menu shows the real level and subagents use it too.',
      pickLabel: 'Default effort',
      placeholder: 'Choose a level…',
      resetOption: 'Not set (use provider default)',
      apply: 'Apply',
      applying: 'Applying…',
      loading: 'Loading models and settings…',
      unavailable: 'This configuration exposes no pi-ai provider settings.',
      catalogError: 'The model catalog is unavailable.',
      retry: 'Retry',
      readOnly: 'These settings are read-only.',
      noProviders: 'No pi-ai providers are configured.',
      current: 'Current provider defaults',
      unset: 'Not set',
      separator: ', ',
      applied: 'Applied {level} to {names}.',
      cleared: 'Cleared the default effort for {names}; it is not set now.',
      already: 'Those providers already use {level}; nothing changed.',
      skipped: 'Skipped {names} (no advertised reasoning efforts, {level} is not supported by every model, or unavailable).',
      nothingToApply: 'No current provider can take this level.',
      saveFailed: 'Save failed: the settings may have been changed elsewhere. Please try again.',
      saveError: 'Save failed: {message}',
      note: 'Takes effect on the next request; a step already running keeps its setting.',
    }

    const CSS = `
      .dre-card { box-sizing: border-box; max-width: 720px; display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
      .dre-title { margin: 0; font: inherit; font-size: 14px; line-height: 22px; font-weight: 500; }
      .dre-text { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
      .dre-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
      .dre-label { font-size: 12px; line-height: 18px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
      .dre-select { box-sizing: border-box; min-width: 156px; height: 32px; padding: 0 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 20px; }
      .dre-button { box-sizing: border-box; height: 32px; padding: 0 14px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 20px; cursor: pointer; }
      .dre-button:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); }
      .dre-select:focus-visible, .dre-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
      .dre-select:disabled, .dre-button:disabled { opacity: 0.5; cursor: default; }
      .dre-chips { display: flex; flex-wrap: wrap; gap: 6px; padding: 0; margin: 0; list-style: none; }
      .dre-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 6px; font-size: 12px; line-height: 18px; }
      .dre-chip-name { color: var(--dsw-alias-label-secondary); }
      .dre-chip-value { color: var(--dsw-alias-label-primary); font-weight: 500; }
      .dre-message { margin: 0; font-size: 12px; line-height: 18px; }
      .dre-success { color: var(--dsw-alias-state-success-primary); }
      .dre-error { color: var(--dsw-alias-state-error-primary); }
      .dre-note { color: var(--dsw-alias-label-secondary); }
    `

    function format(template, params) {
      return String(template).replace(/\{(\w+)\}/g, (_, key) => params[key] ?? `{${key}}`)
    }

    function errorText(error) {
      return error instanceof Error ? error.message : String(error)
    }

    function levelName(id) {
      if (id === 'xhigh') return 'Xhigh'
      if (id === 'max') return 'Max'
      if (id === 'low') return 'Low'
      if (id === 'medium') return 'Medium'
      if (id === 'high') return 'High'
      if (id === 'minimal') return 'Minimal'
      if (id === 'off') return 'Off'
      return id.charAt(0).toUpperCase() + id.slice(1)
    }

    /** Levels every advertised model of one provider declares, in canonical order. */
    function commonLevels(group) {
      if (group === undefined || !Array.isArray(group.models) || group.models.length === 0) return null
      let common = null
      for (const model of group.models) {
        const efforts = model.reasoning && Array.isArray(model.reasoning.efforts) ? model.reasoning.efforts : []
        if (efforts.length === 0) return null
        const ids = new Set(efforts.map(effort => effort.id))
        common = common === null ? ids : new Set([...common].filter(id => ids.has(id)))
      }
      if (common === null) return null
      return LEVEL_ORDER.filter(id => common.has(id))
    }

    /** Small external store around the live model catalog RPC. */
    function createCatalogStore(ctx) {
      let snapshot = { status: 'loading', value: null, error: null }
      const listeners = new Set()
      let generation = 0
      const publish = (next) => {
        snapshot = next
        for (const listener of [...listeners]) listener()
      }
      const subscribe = (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }
      const load = async () => {
        const current = ++generation
        publish({ status: snapshot.value === null ? 'loading' : 'refreshing', value: snapshot.value, error: null })
        try {
          const result = await ctx.remote.models.catalog()
          if (current !== generation) return
          if (!result || !result.ok) {
            publish({ status: 'error', value: snapshot.value, error: result && result.error ? result.error.message : 'catalog unavailable' })
            return
          }
          publish({ status: 'ready', value: result.value, error: null })
        } catch (error) {
          if (current !== generation) return
          publish({ status: 'error', value: snapshot.value, error: errorText(error) })
        }
      }
      const dispose = () => {
        generation += 1
        listeners.clear()
      }
      return { getSnapshot: () => snapshot, subscribe, load, dispose }
    }

    function DefaultReasoningCard({ t, form, catalog }) {
      const id = useId()
      const titleId = `${id}-title`
      const inFlight = useRef(false)
      const formSnapshot = useSyncExternalStore(
        useCallback(listener => form.subscribe(listener), [form]),
        useCallback(() => form.getSnapshot(), [form]),
      )
      const catalogSnapshot = useSyncExternalStore(catalog.subscribe, catalog.getSnapshot)
      const [choice, setChoice] = useState('')
      const [dirty, setDirty] = useState(false)
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(null)

      const value = formSnapshot.value
      const profiles = value && typeof value === 'object' && value.providers && typeof value.providers === 'object'
        ? value.providers
        : null
      const groups = catalogSnapshot.value && Array.isArray(catalogSnapshot.value.groups)
        ? catalogSnapshot.value.groups
        : []
      const providers = useMemo(() => {
        if (profiles === null) return []
        const byId = new Map(groups.map(group => [group.id, group]))
        return Object.keys(profiles).map(providerId => {
          const profile = profiles[providerId] && typeof profiles[providerId] === 'object' ? profiles[providerId] : {}
          const group = byId.get(providerId)
          const current = typeof profile.reasoning === 'string' && profile.reasoning !== '' ? profile.reasoning : undefined
          return {
            id: providerId,
            name: group && typeof group.name === 'string' ? group.name : typeof profile.displayName === 'string' ? profile.displayName : providerId,
            current,
            levels: commonLevels(group),
            advertised: group !== undefined,
          }
        })
      }, [profiles, groups])

      const levels = useMemo(() => {
        const union = new Set()
        for (const provider of providers) for (const level of provider.levels ?? []) union.add(level)
        return LEVEL_ORDER.filter(level => union.has(level))
      }, [providers])

      const commonCurrent = useMemo(() => {
        if (providers.length === 0) return ''
        const first = providers[0].current
        if (first === undefined) return ''
        return providers.every(provider => provider.current === first) ? first : ''
      }, [providers])

      const formReady = formSnapshot.status === 'ready' && profiles !== null
      const catalogReady = catalogSnapshot.status === 'ready' || (catalogSnapshot.value !== null && catalogSnapshot.status !== 'loading')
      const ready = formReady && catalogReady

      useEffect(() => {
        if (!ready || dirty) return
        setChoice(commonCurrent)
      }, [ready, dirty, commonCurrent])

      const displayLevels = useMemo(() => {
        const set = new Set(levels)
        if (commonCurrent !== '') set.add(commonCurrent)
        return LEVEL_ORDER.filter(level => set.has(level))
      }, [levels, commonCurrent])
      const hasAnyCurrent = providers.some(provider => provider.current !== undefined)

      const onApply = async () => {
        if (inFlight.current || busy || !formReady || !formSnapshot.writable || !catalogReady) return
        if (choice === '') {
          const clearList = providers.filter(provider => provider.current !== undefined)
          if (clearList.length === 0) return
          inFlight.current = true
          setBusy(true)
          setNotice(null)
          try {
            const ok = await form.mutate(clearList.map(provider => ({
              op: 'unset',
              path: ['providers', provider.id, 'reasoning'],
            })))
            if (!ok) {
              setNotice({ tone: 'error', text: t('saveFailed') })
              return
            }
            setNotice({
              tone: 'success',
              text: format(t('cleared'), { names: clearList.map(provider => provider.name).join(t('separator')) }),
            })
            setDirty(false)
            await catalog.load()
          } catch (error) {
            setNotice({ tone: 'error', text: format(t('saveError'), { message: errorText(error) }) })
          } finally {
            inFlight.current = false
            setBusy(false)
          }
          return
        }
        const applyList = []
        const alreadyList = []
        const skippedList = []
        for (const provider of providers) {
          if (!provider.advertised || provider.levels === null || !provider.levels.includes(choice)) {
            skippedList.push(provider.name)
          } else if (provider.current === choice) {
            alreadyList.push(provider.name)
          } else {
            applyList.push(provider)
          }
        }
        const level = levelName(choice)
        if (applyList.length === 0) {
          const notes = []
          if (alreadyList.length > 0) notes.push(format(t('already'), { level, names: alreadyList.join(t('separator')) }))
          if (skippedList.length > 0) notes.push(format(t('skipped'), { level, names: skippedList.join(t('separator')) }))
          setNotice(notes.length > 0
            ? { tone: skippedList.length === 0 ? 'success' : 'error', text: notes.join(' ') }
            : { tone: 'error', text: t('nothingToApply') })
          return
        }
        inFlight.current = true
        setBusy(true)
        setNotice(null)
        try {
          const ops = applyList.map(provider => ({
            op: 'set',
            path: ['providers', provider.id, 'reasoning'],
            value: choice,
          }))
          const ok = await form.mutate(ops)
          if (!ok) {
            setNotice({ tone: 'error', text: t('saveFailed') })
            return
          }
          const applied = [...alreadyList, ...applyList.map(provider => provider.name)]
          let message = format(t('applied'), { level, names: applied.join(t('separator')) })
          if (skippedList.length > 0) message += ' ' + format(t('skipped'), { level, names: skippedList.join(t('separator')) })
          setNotice({ tone: skippedList.length === 0 ? 'success' : 'neutral', text: message })
          setDirty(false)
          await catalog.load()
        } catch (error) {
          setNotice({ tone: 'error', text: format(t('saveError'), { message: errorText(error) }) })
        } finally {
          inFlight.current = false
          setBusy(false)
        }
      }

      let body
      if (formSnapshot.status === 'loading' || (catalogSnapshot.status === 'loading' && catalogSnapshot.value === null)) {
        body = h('p', { className: 'dre-text' }, t('loading'))
      } else if (formSnapshot.status === 'unavailable' || !formReady) {
        body = h('p', { className: 'dre-text' }, t('unavailable'))
      } else if (catalogSnapshot.status === 'error' && catalogSnapshot.value === null) {
        body = h('div', { className: 'dre-row' },
          h('p', { className: 'dre-message dre-error' }, `${t('catalogError')} ${catalogSnapshot.error ?? ''}`),
          h('button', { type: 'button', className: 'dre-button', onClick: () => { void catalog.load() } }, t('retry')))
      } else {
        body = h(React.Fragment, null,
          providers.length === 0
            ? h('p', { className: 'dre-text' }, t('noProviders'))
            : h(React.Fragment, null,
              h('span', { className: 'dre-label' }, t('current')),
              h('ul', { className: 'dre-chips' }, providers.map(provider => h('li', { key: provider.id, className: 'dre-chip' },
                h('span', { className: 'dre-chip-name' }, `${provider.name} ·`),
                h('span', { className: 'dre-chip-value' }, provider.current === undefined ? t('unset') : levelName(provider.current)))))),
          h('div', { className: 'dre-row' },
            h('label', { className: 'dre-label', htmlFor: id }, t('pickLabel')),
            h('select', {
              id,
              className: 'dre-select',
              value: choice,
              disabled: busy || !formSnapshot.writable || displayLevels.length === 0,
              onChange: (event) => {
                setChoice(event.target.value)
                setDirty(true)
                setNotice(null)
              },
            },
            h('option', { value: '' }, hasAnyCurrent ? t('resetOption') : t('placeholder')),
            displayLevels.map(level => h('option', { key: level, value: level }, levelName(level)))),
            h('button', {
              type: 'button',
              className: 'dre-button',
              disabled: busy || !formSnapshot.writable || displayLevels.length === 0
                || (choice === '' && !hasAnyCurrent),
              onClick: () => { void onApply() },
            }, busy ? t('applying') : t('apply'))),
          !formSnapshot.writable ? h('p', { className: 'dre-message dre-error' }, t('readOnly')) : null,
          catalogSnapshot.error !== null && catalogSnapshot.value !== null
            ? h('div', { className: 'dre-row' },
              h('p', { className: 'dre-message dre-error' }, `${t('catalogError')} ${catalogSnapshot.error}`),
              h('button', { type: 'button', className: 'dre-button', onClick: () => { void catalog.load() } }, t('retry')))
            : null,
          notice === null
            ? null
            : h('p', {
              className: `dre-message dre-${notice.tone === 'error' ? 'error' : notice.tone === 'success' ? 'success' : 'note'}`,
              role: notice.tone === 'error' ? 'alert' : 'status',
            }, notice.text))
      }

      return h('section', {
        className: 'dre-card',
        'data-dsh-default-reasoning-effort': '',
        'aria-labelledby': titleId,
        'aria-busy': busy,
      },
        h('style', null, CSS),
        h('h3', { className: 'dre-title', id: titleId }, t('title')),
        h('p', { className: 'dre-text' }, t('description')),
        body,
        ready ? h('p', { className: 'dre-note dre-message' }, t('note')) : null)
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.models', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'default-reasoning-effort: dictionaries')
        const form = ctx.configForms.get(SETTINGS_NS)
        const catalog = createCatalogStore(ctx)
        ctx.effect(() => () => catalog.dispose(), 'default-reasoning-effort: catalog')
        void catalog.load()
        const refresh = () => { void catalog.load() }
        ctx.effect(() => ctx.remote.$on('llm/adapters-updated', refresh), 'default-reasoning-effort: adapter updates')
        ctx.effect(() => ctx.remote.$on('llm/models-updated', refresh), 'default-reasoning-effort: model updates')
        ctx.effect(() => ctx.remote.$on('settings/document-updated', refresh), 'default-reasoning-effort: settings updates')
        ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer',
          id: 'default-reasoning-effort',
          order: 20,
          locale: NS,
          inject: () => ({ form, catalog }),
        }, DefaultReasoningCard))
      },
    }
  },
})
