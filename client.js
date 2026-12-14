window.__ModuleLoader__.load({
  id: 'dsh-context-staging',
  factory(require) {
    const { createElement: h, useCallback, useEffect, useId, useRef, useState } = require('react')
    const slot = 'settings.general.group.data.item'
    const locale = 'context-staging.storage'
    const endpoint = '/api/context-staging/storage'
    const fields = ['cardBytes', 'snapshotBytes', 'indexBytes', 'vectorBytes']
    const dictionaries = {
      en: {
        title: 'Context staging storage', refresh: 'Refresh', total: 'Total', session: 'Session ID', usage: 'Usage', action: 'Action',
        cardBytes: 'Cards and references', snapshotBytes: 'Display snapshots', indexBytes: 'Search index', vectorBytes: 'Vectors',
        empty: 'No saved context staging data.', loading: 'Loading storage usage…', deleting: 'Deleting session plugin data…', loadError: 'Could not load storage usage.',
        deleteError: 'Could not complete the deletion request. Refresh to check storage usage.', deleted: 'Session plugin data deleted.',
        remove: 'Delete plugin data', evidence: 'Release display snapshots', card: 'Delete a card', cardId: 'Saved card ID',
        cardIdHint: 'Copy the ID from the historical card or its parent card.',
        cancel: 'Cancel', confirm: 'Confirm deletion', running: 'Cleanup is unavailable while the session is running.',
        missingCard: 'This card is unavailable in the selected session.',
        evidenceCleared: 'Display snapshots released. Cards remain available.', cardDeleted: 'Historical card deleted.',
        evidenceWarning: 'Cards and verified DSH event references remain readable. Plugin-owned display snapshots will be unavailable.',
        cardWarning: 'This card and its recovery references will become unavailable. Parent cards and snapshots used by other cards are retained.',
        warning: 'Saved cards and snapshots for this session will no longer be recoverable through Context Staging. DSH history and Spill files are retained.',
        description: 'Counts saved plugin content in bytes. Freed SQLite space can be reused by the plugin.',
      },
      zh: {
        title: '上下文暂存占用', refresh: '刷新', total: '总占用', session: '会话 ID', usage: '占用明细', action: '操作',
        cardBytes: '卡片与引用', snapshotBytes: '展示快照', indexBytes: '搜索索引', vectorBytes: '向量',
        empty: '暂无已保存的上下文暂存数据。', loading: '正在读取存储占用…', deleting: '正在删除该会话的插件数据…', loadError: '无法读取存储占用。',
        deleteError: '无法完成删除请求，请刷新以核对存储占用。', deleted: '已删除该会话的插件数据。',
        remove: '删除插件数据', evidence: '释放展示快照', card: '删除单张卡片', cardId: '已保存的卡片 ID',
        cardIdHint: '从历史卡片或它的父卡片复制 ID。',
        cancel: '取消', confirm: '确认删除', running: '会话运行期间无法清理。',
        missingCard: '所选会话中找不到这张卡片。',
        evidenceCleared: '已释放展示快照，卡片仍可回读。', cardDeleted: '已删除历史卡片。',
        evidenceWarning: '卡片和已校验的 DSH 事件引用仍可回读。插件保存的展示快照将无法恢复。',
        cardWarning: '这张卡片及其恢复引用将无法回读。父卡片和其他卡片依赖的快照继续保留。',
        warning: '该会话保存的卡片和快照将无法通过上下文暂存回读。DSH 会话历史与 Spill 文件继续保留。',
        description: '以字节计量已保存的插件内容。释放的 SQLite 空间可供插件复用。',
      },
    }
    const styles = `
      .context-staging-storage { padding: 16px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); font-size: 14px; }
      .context-staging-storage h3 { margin: 0; font-size: 14px; font-weight: 600; }
      .context-staging-storage p { margin: 6px 0; }
      .context-staging-storage .storage-description { color: var(--dsw-alias-label-secondary); font-size: 12px; }
      .context-staging-storage .storage-heading { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; }
      .context-staging-storage .storage-table { overflow: auto; }
      .context-staging-storage table { width: 100%; border-collapse: collapse; text-align: start; font-variant-numeric: tabular-nums; }
      .context-staging-storage :is(th, td) { text-align: start; padding: 8px; vertical-align: top; border-block-end: 0.5px solid var(--dsw-alias-border-l2); }
      .context-staging-storage th[scope=row] { word-break: break-word; white-space: normal; }
      .context-staging-storage dl { margin: 4px 0 0; font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .context-staging-storage dl > div { display: flex; justify-content: space-between; gap: 8px; }
      .context-staging-storage dd { margin: 0; white-space: nowrap; }
      .context-staging-storage button { font: inherit; color: inherit; background: transparent; cursor: pointer; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; padding: 4px 8px; }
      .context-staging-storage button:disabled { opacity: .55; cursor: default; }
      .context-staging-storage .storage-confirm { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
      .context-staging-storage .storage-card-id { display: grid; gap: 4px; margin-block: 8px; }
      .context-staging-storage .storage-card-id input { max-width: 100%; color: inherit; font: inherit; }
    `

    function StorageRow({ t }) {
      const [report, setReport] = useState(null)
      const [pending, setPending] = useState('loading')
      const [selected, setSelected] = useState(null)
      const [cardId, setCardId] = useState('')
      const [status, setStatus] = useState(null)
      const controller = useRef(null)
      const focusTarget = useRef(null)
      const refreshButton = useRef(null)
      const warningId = useId()
      const cardInputId = useId()
      const cardIdHint = useId()
      const focusOnMount = target => node => {
        if (node && focusTarget.current === target) {
          node.focus()
          focusTarget.current = null
        }
      }
      const request = useCallback(async selection => {
        const deleting = selection !== undefined
        controller.current?.abort()
        const operation = new AbortController()
        controller.current = operation
        setPending(deleting ? 'deleting' : 'loading')
        setStatus(null)
        try {
          const response = await fetch(deleting ? `${endpoint}?${new URLSearchParams(selection)}` : endpoint, {
            ...(deleting ? { method: 'DELETE', headers: { 'X-Context-Staging-Confirm': `delete-${selection.scope}` } } : {}),
            signal: operation.signal,
          })
          if (operation.signal.aborted) return
          if (deleting && response.status === 409) {
            setStatus('running')
            setReport(current => ({ ...current, sessions: current.sessions.map(row =>
              row.sessionId === selection.sessionId ? { ...row, running: true } : row) }))
            focusTarget.current = 'refresh'
            setSelected(null)
            return
          }
          if (deleting && response.status === 404) {
            focusTarget.current = 'cancel'
            setStatus('missingCard')
            return
          }
          if (!response.ok) throw new Error('Storage request failed')
          const result = await response.json()
          if (operation.signal.aborted) return
          setReport(result)
          if (deleting) {
            focusTarget.current = 'refresh'
            setSelected(null)
            setStatus({ session: 'deleted', evidence: 'evidenceCleared', card: 'cardDeleted' }[selection.scope])
          }
        } catch {
          if (!operation.signal.aborted) {
            if (deleting) focusTarget.current = 'cancel'
            setStatus(deleting ? 'deleteError' : 'loadError')
          }
        } finally {
          if (!operation.signal.aborted) setPending(null)
        }
      }, [])
      useEffect(() => {
        void request()
        return () => controller.current?.abort()
      }, [request])
      useEffect(() => {
        if (!pending && focusTarget.current === 'refresh') {
          refreshButton.current?.focus()
          focusTarget.current = null
        }
      }, [pending])
      const format = new Intl.NumberFormat(undefined, { style: 'unit', unit: 'byte' })
      const headers = ['session', 'usage', 'action'].map(key => h('th', { key, scope: 'col' }, t(key)))
      const rows = report?.sessions.map(row => {
        const breakdown = fields.map(key => h('div', { key }, h('dt', null, t(key)), h('dd', null, format.format(row[key]))))
        const total = fields.reduce((sum, key) => sum + row[key], 0)
        const actions = row.running ? h('p', null, t('running')) : selected?.sessionId === row.sessionId ? h('div', null,
          h('p', { id: warningId }, t({ session: 'warning', evidence: 'evidenceWarning', card: 'cardWarning' }[selected.scope])),
          selected.scope === 'card' && h('div', { className: 'storage-card-id' },
            h('label', { htmlFor: cardInputId }, t('cardId')),
            h('input', { id: cardInputId, value: cardId, disabled: !!pending, onChange: event => setCardId(event.target.value),
              ref: focusOnMount('cardId'), 'aria-describedby': `${warningId} ${cardIdHint}` }),
            h('span', { id: cardIdHint, className: 'storage-description' }, t('cardIdHint'))),
          h('div', { className: 'storage-confirm' },
            h('button', { type: 'button', disabled: !!pending, ref: focusOnMount('cancel'), onClick: () => {
              focusTarget.current = `${row.sessionId}:${selected.scope}`
              setSelected(null)
            } }, t('cancel')),
            h('button', { type: 'button', disabled: !!pending || (selected.scope === 'card' && !cardId.trim()), 'aria-describedby': warningId,
              onClick: () => void request({ ...selected, ...(selected.scope === 'card' && { cardId: cardId.trim() }) }) }, t('confirm')))) :
          h('div', { className: 'storage-confirm' }, ...Object.entries({ evidence: 'evidence', card: 'card', session: 'remove' }).map(([scope, key]) => h('button', {
            key: scope, type: 'button', disabled: !!pending || (scope === 'evidence' && !row.snapshotBytes),
            'aria-label': `${t(key)} ${row.sessionId}`, ref: focusOnMount(`${row.sessionId}:${scope}`),
            onClick: () => {
              focusTarget.current = scope === 'card' ? 'cardId' : 'cancel'
              setCardId('')
              setSelected({ sessionId: row.sessionId, scope })
            },
          }, t(key))))
        return h('tr', { key: row.sessionId },
          h('th', { scope: 'row' }, row.sessionId),
          h('td', null, format.format(total), h('dl', null, ...breakdown)),
          h('td', null, actions))
      })

      return h('section', { className: 'context-staging-storage', 'aria-label': t('title') },
        h('style', null, styles),
        h('div', { className: 'storage-heading' },
          h('h3', null, t('title')),
          h('button', { type: 'button', disabled: !!pending, ref: refreshButton, onClick: () => {
            focusTarget.current = 'refresh'
            setSelected(null)
            void request()
          } }, t('refresh'))),
        h('p', { className: 'storage-description' }, t('description')),
        h('p', { role: 'status' }, pending || status ? t(pending ?? status) : null),
        report && h('p', null, `${t('total')} · ${format.format(report.totalBytes)}`),
        rows && (rows.length === 0 ? h('p', null, t('empty')) :
          h('div', { className: 'storage-table', role: 'region', tabIndex: 0, 'aria-label': t('usage') },
            h('table', null, h('thead', null, h('tr', null, ...headers)), h('tbody', null, ...rows)))))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(locale, dictionaries))
        ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: 'context-staging-storage', order: 95, locale }, StorageRow))
      },
    }
  },
})
