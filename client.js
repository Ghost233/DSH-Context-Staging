window.__ModuleLoader__.load({
  id: 'dsh-context-staging',
  factory(require) {
    const { createElement: h, useCallback, useEffect, useId, useRef, useState } = require('react')
    const slot = 'settings.general.group.data.item'
    const locale = 'context-staging.storage'
    const endpoint = '/api/context-staging/storage'
    const quotaEndpoint = '/api/context-staging/storage/quota'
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
        quotaTitle: 'Space limit and automatic release', quotaDescription: 'Only plugin cards, snapshots, indexes and vectors count toward this soft limit. DSH history and Spill files are never scanned or changed.',
        quotaLimit: 'Soft limit (MiB)', warningLow: 'Lower warning (%)', warningHigh: 'Upper warning (%)', reclaimAt: 'Auto reclaim at (%)', reclaimTarget: 'Reclaim target (%)',
        saveSettings: 'Save limits', settingsSaved: 'Space limits saved.', settingsError: 'Could not save space settings. Check the values and try again.', restoreDefaults: 'Restore defaults', defaultsRestored: 'Default space settings restored.',
        usageSummary: 'Plugin storage', percentOfLimit: '% of soft limit', warningLowText: 'Plugin storage crossed the lower warning line. Increase the limit or release old session data below.', warningHighText: 'Plugin storage crossed the upper warning line. Increase the limit or release old session data below.',
        pausedText: 'Plugin storage exceeds the soft limit and eligible plugin data is exhausted. New compression is paused; existing cards remain readable and DSH continues normally. Increase the limit or release plugin data to resume.',
        reclaimTitle: 'Automatic release result', reachedTarget: 'Reached the target.', belowTarget: 'Eligible plugin data is exhausted; the target was not reached.', freed: 'Freed', remaining: 'Remaining', target: 'Target', actions: 'Actions',
        reclaimHistory: 'Recent storage notices', noNotices: 'No storage warnings or automatic releases yet.',
        noticeLow: 'Lower warning', noticeHigh: 'Upper warning', noticeReclaim: 'Automatic release', noticePaused: 'Compression paused', noticeResumed: 'Compression resumed',
        stageTitle: 'Release order and categories', archivedEvidence: 'Archived sessions: release display snapshots', archivedCards: 'Archived sessions: delete remaining plugin data', inactiveEvidence: 'Inactive sessions (least recently used): release display snapshots',
        stageHint: 'Running sessions are always protected. Use the arrows to change category order.', enabled: 'Enabled', moveUp: 'Move up', moveDown: 'Move down', orderSaved: 'Release order saved.',
        saving: 'Saving space settings…', quotaLoadError: 'Could not load space settings.',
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
        quotaTitle: '空间上限与自动释放', quotaDescription: '仅插件自己的卡片、快照、索引和向量计入此软上限。不会扫描或改动 DSH 会话历史与 Spill 文件。',
        quotaLimit: '容量上限（MiB）', warningLow: '下限提醒（%）', warningHigh: '上限提醒（%）', reclaimAt: '自动回收水位（%）', reclaimTarget: '回收目标（%）',
        saveSettings: '保存额度设置', settingsSaved: '已保存空间设置。', settingsError: '无法保存空间设置，请检查数值后重试。', restoreDefaults: '恢复默认', defaultsRestored: '已恢复默认空间设置。',
        usageSummary: '插件存储占用', percentOfLimit: '% 软上限', warningLowText: '插件存储已跨过下限提醒水位。可以增大额度，或在下方手动释放旧会话的插件数据。', warningHighText: '插件存储已跨过上限提醒水位。可以增大额度，或在下方手动释放旧会话的插件数据。',
        pausedText: '插件存储已超过软上限且没有更多可释放资料，已暂停新增压缩。已有卡片仍可回读，DSH 继续正常工作。增大额度或释放插件数据后会自动恢复。',
        reclaimTitle: '自动释放结果', reachedTarget: '已回收到目标水位。', belowTarget: '可回收的插件资料不足，未达到目标水位。', freed: '已释放', remaining: '当前占用', target: '目标占用', actions: '清理项',
        reclaimHistory: '最近存储提示', noNotices: '尚无存储预警或自动释放记录。',
        noticeLow: '下限提醒', noticeHigh: '上限提醒', noticeReclaim: '自动释放', noticePaused: '已暂停新增压缩', noticeResumed: '已恢复新增压缩',
        stageTitle: '释放顺序与类别', archivedEvidence: '最早归档：释放展示原文', archivedCards: '最早归档：清除剩余插件资料', inactiveEvidence: '最久未用且非归档：释放展示原文',
        stageHint: '运行中的会话始终受保护。可用上下按钮调整类别顺序。', enabled: '启用', moveUp: '上移', moveDown: '下移', orderSaved: '已保存释放顺序。',
        saving: '正在保存空间设置…', quotaLoadError: '无法读取空间设置。',
      },
    }
    const styles = `
      .context-staging-storage { padding: 16px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); font-size: 14px; }
      .context-staging-storage h3 { margin: 0; font-size: 14px; font-weight: 600; }
      .context-staging-storage h4 { margin: 12px 0 4px; font-size: 13px; font-weight: 600; }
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
      .context-staging-storage input { font: inherit; color: inherit; }
      .context-staging-storage .storage-confirm { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
      .context-staging-storage .storage-card-id { display: grid; gap: 4px; margin-block: 8px; }
      .context-staging-storage .storage-card-id input { max-width: 100%; }
      .context-staging-storage .quota-panel { margin-top: 12px; padding-top: 12px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
      .context-staging-storage .quota-bar { height: 8px; overflow: hidden; border-radius: 4px; background: var(--dsw-alias-border-l2); margin: 6px 0; }
      .context-staging-storage .quota-bar span { display: block; height: 100%; background: var(--dsw-alias-label-primary); }
      .context-staging-storage .quota-bar.warning span { background: #d97706; }
      .context-staging-storage .quota-bar.danger span { background: #dc2626; }
      .context-staging-storage .quota-alert { padding: 8px 10px; border: 1px solid #d97706; border-radius: 6px; background: rgba(217, 119, 6, .08); }
      .context-staging-storage .quota-alert.danger { border-color: #dc2626; background: rgba(220, 38, 38, .08); }
      .context-staging-storage .quota-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 8px; margin: 8px 0; }
      .context-staging-storage .quota-grid label { display: grid; gap: 3px; font-size: 12px; }
      .context-staging-storage .quota-grid input { width: 100%; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; padding: 4px 6px; background: transparent; }
      .context-staging-storage .quota-stages { list-style: none; padding: 0; margin: 6px 0; display: grid; gap: 6px; }
      .context-staging-storage .quota-stages li { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
      .context-staging-storage .quota-stages label { display: flex; align-items: center; gap: 4px; flex: 1 1 220px; }
      .context-staging-storage .quota-notices { margin: 6px 0; padding-inline-start: 18px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
    `

    function policyDraft(policy) {
      return {
        quotaMiB: String(policy.quotaBytes / (1024 * 1024)),
        warningLow: String(Math.round(policy.warningLowRatio * 100)),
        warningHigh: String(Math.round(policy.warningHighRatio * 100)),
        reclaimAt: String(Math.round(policy.reclaimRatio * 100)),
        reclaimTarget: String(Math.round(policy.reclaimTargetRatio * 100)),
        stages: policy.stages.map(stage => ({ ...stage })),
      }
    }

    function StorageRow({ t }) {
      const [report, setReport] = useState(null)
      const [pending, setPending] = useState('loading')
      const [selected, setSelected] = useState(null)
      const [cardId, setCardId] = useState('')
      const [status, setStatus] = useState(null)
      const [quotaReport, setQuotaReport] = useState(null)
      const [draft, setDraft] = useState(null)
      const [quotaPending, setQuotaPending] = useState(null)
      const [quotaStatus, setQuotaStatus] = useState(null)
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
        if (!report) return
        const operation = new AbortController()
        fetch(quotaEndpoint, { signal: operation.signal })
          .then(response => { if (!response.ok) throw new Error('quota'); return response.json() })
          .then(result => {
            if (operation.signal.aborted) return
            setQuotaReport(result)
            setDraft(policyDraft(result.policy))
          })
          .catch(() => { if (!operation.signal.aborted) setQuotaStatus('quotaLoadError') })
        return () => operation.abort()
      }, [report])
      useEffect(() => {
        if (!pending && focusTarget.current === 'refresh') {
          refreshButton.current?.focus()
          focusTarget.current = null
        }
      }, [pending])
      const format = new Intl.NumberFormat(undefined, { style: 'unit', unit: 'byte' })
      const savePolicy = useCallback(async (payload, successKey) => {
        setQuotaPending('saving')
        setQuotaStatus(null)
        try {
          const response = await fetch(quotaEndpoint, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
          if (!response.ok) throw new Error('policy')
          const result = await response.json()
          setQuotaReport(result)
          setDraft(policyDraft(result.policy))
          setQuotaStatus(successKey)
          void request()
        } catch {
          setQuotaStatus('settingsError')
        } finally {
          setQuotaPending(null)
        }
      }, [request])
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
      const usageInfo = quotaReport && (() => {
        const { usage, level, policy, notices = [], lastReclaim, paused } = quotaReport
        const percent = Math.round(usage.ratio * 1000) / 10
        const barClass = `quota-bar${level === 2 ? ' danger' : level === 1 ? ' warning' : ''}`
        const noticeLabel = kind => t({ 'warning-low': 'noticeLow', 'warning-high': 'noticeHigh', reclaim: 'noticeReclaim', paused: 'noticePaused', resumed: 'noticeResumed' }[kind] ?? 'noticeReclaim')
        const stageKey = { 'archived-evidence': 'archivedEvidence', 'archived-cards': 'archivedCards', 'inactive-evidence': 'inactiveEvidence' }
        const stageLabel = kind => t(stageKey[kind])
        const submit = event => {
          event.preventDefault()
          if (!draft) return
          const quotaMiB = Number(draft.quotaMiB)
          const warningLow = Number(draft.warningLow)
          const warningHigh = Number(draft.warningHigh)
          const reclaimAt = Number(draft.reclaimAt)
          const reclaimTarget = Number(draft.reclaimTarget)
          if (!Number.isFinite(quotaMiB) || quotaMiB <= 0 || ![warningLow, warningHigh, reclaimAt, reclaimTarget].every(Number.isFinite)) {
            setQuotaStatus('settingsError')
            return
          }
          void savePolicy({
            quotaBytes: Math.max(1, Math.round(quotaMiB * 1024 * 1024)),
            warningLowRatio: warningLow / 100,
            warningHighRatio: warningHigh / 100,
            reclaimRatio: reclaimAt / 100,
            reclaimTargetRatio: reclaimTarget / 100,
          }, 'settingsSaved')
        }
        const updateStages = stages => {
          setDraft(current => ({ ...current, stages }))
          void savePolicy({ stages }, 'orderSaved')
        }
        const moveStage = (index, delta) => {
          const target = index + delta
          if (target < 0 || target >= draft.stages.length) return
          const stages = draft.stages.map(stage => ({ ...stage }))
          const [item] = stages.splice(index, 1)
          stages.splice(target, 0, item)
          updateStages(stages)
        }
        return h('div', { className: 'quota-panel' },
          h('h4', null, t('quotaTitle')),
          h('p', { className: 'storage-description' }, t('quotaDescription')),
          h('p', null, `${t('usageSummary')} · ${format.format(usage.totalBytes)} / ${format.format(policy.quotaBytes)} · ${percent}${t('percentOfLimit')}`),
          h('div', { className: barClass, role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.min(100, Math.round(usage.ratio * 100)), 'aria-label': t('usageSummary') },
            h('span', { style: { width: `${Math.min(100, Math.max(0, usage.ratio * 100))}%` } })),
          paused ? h('p', { className: 'quota-alert danger', role: 'status' }, t('pausedText')) :
            level > 0 && h('p', { className: `quota-alert${level === 2 ? ' danger' : ''}`, role: 'status' }, t(level === 2 ? 'warningHighText' : 'warningLowText')),
          draft && h('form', { onSubmit: submit },
            h('div', { className: 'quota-grid' },
              [['quotaMiB', 'quotaLimit'], ['warningLow', 'warningLow'], ['warningHigh', 'warningHigh'], ['reclaimAt', 'reclaimAt'], ['reclaimTarget', 'reclaimTarget']].map(([key, label]) =>
                h('label', { key }, t(label), h('input', { type: 'number', step: 'any', min: '0', value: draft[key], disabled: !!quotaPending,
                  onChange: event => setDraft(current => ({ ...current, [key]: event.target.value })) })))),
            h('div', { className: 'storage-confirm' },
              h('button', { type: 'submit', disabled: !!quotaPending }, t('saveSettings')),
              h('button', { type: 'button', disabled: !!quotaPending, onClick: () => void savePolicy({ reset: true }, 'defaultsRestored') }, t('restoreDefaults')))),
          h('h4', null, t('stageTitle')),
          h('p', { className: 'storage-description' }, t('stageHint')),
          draft && h('ul', { className: 'quota-stages' }, ...draft.stages.map((stage, index) => h('li', { key: stage.kind },
            h('label', null, h('input', { type: 'checkbox', checked: stage.enabled, disabled: !!quotaPending,
              onChange: event => {
                const stages = draft.stages.map((item, itemIndex) => itemIndex === index ? { ...item, enabled: event.target.checked } : { ...item })
                updateStages(stages)
              } }), stageLabel(stage.kind)),
            h('button', { type: 'button', disabled: !!quotaPending || index === 0, 'aria-label': `${t('moveUp')} ${stageLabel(stage.kind)}`, onClick: () => moveStage(index, -1) }, t('moveUp')),
            h('button', { type: 'button', disabled: !!quotaPending || index === draft.stages.length - 1, 'aria-label': `${t('moveDown')} ${stageLabel(stage.kind)}`, onClick: () => moveStage(index, 1) }, t('moveDown'))))),
          (quotaPending || quotaStatus) && h('p', { role: 'status' }, t(quotaPending ? 'saving' : quotaStatus)),
          lastReclaim && h('div', { className: 'quota-panel' },
            h('h4', null, t('reclaimTitle')),
            h('p', null, `${t('freed')} ${format.format(lastReclaim.freedBytes)} · ${t('remaining')} ${format.format(lastReclaim.afterBytes)} / ${t('target')} ${format.format(lastReclaim.targetBytes)} · ${t(lastReclaim.reachedTarget ? 'reachedTarget' : 'belowTarget')}`),
            h('p', { className: 'storage-description' }, `${t('actions')} · ${lastReclaim.actions.length}`)),
          h('h4', null, t('reclaimHistory')),
          notices.length === 0 ? h('p', { className: 'storage-description' }, t('noNotices')) :
            h('ul', { className: 'quota-notices' }, ...notices.slice(-6).reverse().map(notice => h('li', { key: notice.id },
              `${noticeLabel(notice.kind)}${notice.kind === 'reclaim' ? ` · ${t('freed')} ${format.format(notice.freedBytes)}` : ` · ${Math.round((notice.ratio ?? 0) * 1000) / 10}%`}`))))
      })()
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
        usageInfo,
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
