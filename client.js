window.__ModuleLoader__.load({
  id: 'dsh-context-staging',
  factory(require) {
    const { Fragment, createElement: h, useCallback, useEffect, useId, useRef, useState } = require('react')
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

    const cardsLocale = 'context-staging.cards'
    const cardsEndpoint = '/api/context-staging/cards'
    const cardNodeKind = 'context-staging-card'
    const cardDictionaries = {
      en: {
        'kind.output': 'Tool output', 'kind.phase': 'PTC phase', 'kind.parent': 'Merged card', titleFallback: 'Context summary',
        minimal: 'Minimal', standard: 'Full', showOriginals: 'Original + card', foldOriginals: 'Fold originals',
        expand: 'Expand in place', collapse: 'Hide originals', jump: 'Jump to full card',
        foldedBar: 'Folded process', jumpMissing: 'The full card is outside the loaded history.',
        net: 'This compression', benefit: '≈ {before} → {after} Token · saved {saved} ({ratio})', noBenefit: 'Benefit not recorded',
        savedShort: 'Saved ≈ {saved} Token', risks: 'Risks & unresolved', none: 'None recorded',
        children: 'Subcards {count}', events: 'Original events {count}', riskCount: 'Risks {count}',
        noConclusion: 'No conclusion text recorded.',
        loadError: 'Context staging cards are unavailable. The original transcript remains available.', retry: 'Retry',
        missingCard: 'This saved card summary is unavailable or was cleaned up. The original transcript remains available.',
        statusUnsubmitted: 'The card replacement was not submitted. Saved evidence remains available.',
        statusUnknown: 'The card replacement outcome is unknown. The original transcript remains available.',
        statusPending: 'The card replacement is not confirmed yet. The original transcript remains available.',
        childList: 'Child cards: ', shortSaved: 'Saved {saved} Token',
        drillChildren: 'Show subcards ({count})', collapseChildren: 'Hide subcards',
        expandDetails: 'Show details', collapseDetails: 'Hide details',
        jumpOriginal: 'Open original process', hideOriginal: 'Hide original process', backParent: 'Back to parent card',
      },
      zh: {
        'kind.output': '工具输出', 'kind.phase': 'PTC 阶段', 'kind.parent': '合并卡片', titleFallback: '上下文摘要',
        minimal: '极简', standard: '完整', showOriginals: '原记录 + 卡片', foldOriginals: '折叠原记录',
        expand: '原位展开', collapse: '收起原文', jump: '跳到完整卡片',
        foldedBar: '已折叠过程', jumpMissing: '完整卡片尚未加载在当前历史中。',
        net: '当次净收益', benefit: '预计 {before} → {after} Token · 节省 {saved}（{ratio}）', noBenefit: '未记录净收益',
        savedShort: '节省约 {saved} Token', risks: '风险与未决', none: '无记录',
        children: '子项 {count}', events: '原始事件 {count} 条', riskCount: '风险 {count}',
        noConclusion: '未记录结论正文。',
        loadError: '上下文暂存卡片暂时不可用，原始会话记录仍可使用。', retry: '重试',
        missingCard: '这张卡片的摘要已清理或暂不可用，原始会话记录仍可使用。',
        statusUnsubmitted: '这次替换未提交，已保存的资料仍可回看。',
        statusUnknown: '这次替换结果未知，原始会话记录仍可使用。',
        statusPending: '这次替换尚未确认，原始会话记录仍可使用。',
        childList: '子卡片：', shortSaved: '节省 {saved} Token',
        drillChildren: '展开子项（{count}）', collapseChildren: '收起子项',
        expandDetails: '展开详情', collapseDetails: '收起详情',
        jumpOriginal: '跳到原过程', hideOriginal: '收起原过程', backParent: '返回父卡片',
      },
    }
    const cardStyles = `
      .dsh-cs-wrap { margin: 8px 0; color: var(--dsw-alias-label-primary, #1f2430); font-size: 13px; }
      .dsh-cs-card { border: 1px solid var(--dsw-alias-border-l2, #d7dce5); border-radius: 12px; background: var(--dsw-alias-bg-layer-1, #ffffff); box-shadow: 3px 3px 0 var(--dsw-alias-border-l2, #d7dce5); padding: 12px 14px; }
      .dsh-cs-card:focus-visible, .dsh-cs-card:focus { outline: 2px solid var(--dsw-alias-state-business-primary, #3b6ef5); outline-offset: 2px; }
      .dsh-cs-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px; }
      .dsh-cs-heading { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; min-width: 0; }
      .dsh-cs-kind { border: 1px solid var(--dsw-alias-state-business-primary, #3b6ef5); color: var(--dsw-alias-state-business-primary, #2f5bd3); background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #3b6ef5) 12%, transparent); border-radius: 999px; padding: 1px 8px; font-size: 11px; font-weight: 600; white-space: nowrap; }
      .dsh-cs-title { font-weight: 650; font-size: 14px; }
      .dsh-cs-id { font-size: 11px; opacity: .68; overflow-wrap: anywhere; }
      .dsh-cs-controls { display: flex; flex-wrap: wrap; gap: 6px; }
      .dsh-cs-btn { font: inherit; font-size: 12px; color: var(--dsw-alias-label-primary, #1f2430); background: var(--dsw-alias-bg-layer-2, #f5f7fb); cursor: pointer; border: 1px solid var(--dsw-alias-border-l2, #cfd6e3); border-radius: 8px; padding: 3px 9px; line-height: 1.5; }
      .dsh-cs-btn:hover { border-color: var(--dsw-alias-state-business-primary, #3b6ef5); }
      .dsh-cs-btn:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #3b6ef5); outline-offset: 1px; }
      .dsh-cs-btn-primary { background: var(--dsw-alias-button-primary-fill, #3b6ef5); border-color: var(--dsw-alias-button-primary-fill, #3b6ef5); color: var(--dsw-alias-label-primary-inverted, #ffffff); }
      .dsh-cs-btn-primary:hover { background: var(--dsw-alias-button-primary-hover, #2f5bd3); border-color: var(--dsw-alias-button-primary-hover, #2f5bd3); }
      .dsh-cs-conclusion { margin: 10px 0 6px; white-space: pre-wrap; line-height: 1.55; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
      .dsh-cs-risks { margin: 8px 0; padding: 8px 10px; border-left: 3px solid var(--dsw-alias-state-warn-primary, #d98b16); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d98b16) 9%, transparent); border-radius: 6px; }
      .dsh-cs-risks ul { margin: 4px 0 0; padding-inline-start: 18px; }
      .dsh-cs-label { font-size: 11px; font-weight: 600; opacity: .8; }
      .dsh-cs-muted { font-size: 12px; opacity: .65; }
      .dsh-cs-stats { display: flex; flex-wrap: wrap; gap: 6px 14px; margin-top: 8px; font-size: 12px; font-variant-numeric: tabular-nums; }
      .dsh-cs-benefit { font-weight: 600; }
      .dsh-cs-childlist { margin-top: 6px; font-size: 11px; opacity: .75; overflow-wrap: anywhere; }
      .dsh-cs-minimal { padding: 7px 10px; box-shadow: 2px 2px 0 var(--dsw-alias-border-l2, #d7dce5); }
      .dsh-cs-child { padding: 8px 12px; box-shadow: 2px 2px 0 var(--dsw-alias-border-l2, #d7dce5); border-left: 3px solid var(--dsw-alias-state-business-primary, #3b6ef5); }
      .dsh-cs-child .dsh-cs-title { font-size: 13px; }
      .dsh-cs-minimal-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; margin-top: 5px; font-size: 12px; }
      .dsh-cs-short { min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dsh-cs-mini-metric { color: var(--dsw-alias-label-secondary, #596273); white-space: nowrap; }
      .dsh-cs-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 7px 10px; border: 1px dashed var(--dsw-alias-border-l2, #cfd6e3); border-radius: 10px; background: var(--dsw-alias-bg-layer-2, #f7f9fc); font-size: 12px; }
      .dsh-cs-badge { font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-secondary, #596273); }
      .dsh-cs-bar-title { font-weight: 600; }
      .dsh-cs-bar-conclusion { min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .78; }
      .dsh-cs-notice { font-size: 11px; color: var(--dsw-alias-state-warn-label, #a86508); }
      .dsh-cs-error { border-color: var(--dsw-alias-state-warn-primary, #d98b16); }
      .dsh-cs-error-text { margin-bottom: 8px; }
    `

    const cardSessions = new Map()
    function cardSession(sessionId) {
      let state = cardSessions.get(sessionId)
      if (!state) {
        state = { status: 'idle', cards: [], error: null, revision: 0, listeners: new Set(), generation: 0, minimal: false, mode: 'fold', expanded: new Set(), drilled: new Set(), details: new Set() }
        cardSessions.set(sessionId, state)
      }
      return state
    }
    function emitCard(state) {
      state.revision++
      for (const listener of [...state.listeners]) listener()
    }
    function subscribeCardSession(sessionId, listener) {
      const state = cardSession(sessionId)
      state.listeners.add(listener)
      return () => { state.listeners.delete(listener) }
    }
    async function refreshCards(sessionId, force = false) {
      if (!sessionId) return
      const state = cardSession(sessionId)
      if (state.status === 'loading' && !force) return
      const generation = ++state.generation
      state.status = 'loading'
      state.error = null
      emitCard(state)
      try {
        const response = await fetch(`${cardsEndpoint}?${new URLSearchParams({ sessionId })}`, { cache: 'no-store' })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const body = await response.json()
        if (!Array.isArray(body?.cards)) throw new Error('Invalid card response')
        if (state.generation !== generation) return
        state.cards = body.cards
        state.status = 'ready'
      } catch (error) {
        if (state.generation !== generation) return
        state.status = 'error'
        state.error = error?.message || 'request failed'
      }
      emitCard(state)
    }
    function toggleMinimal(sessionId) { const state = cardSession(sessionId); state.minimal = !state.minimal; emitCard(state) }
    function switchMode(sessionId) { const state = cardSession(sessionId); state.mode = state.mode === 'fold' ? 'originals' : 'fold'; emitCard(state) }
    function toggleExpanded(sessionId, id, order, nodeStore) {
      const state = cardSession(sessionId)
      const chain = []
      const seen = new Set()
      for (let card = state.cards.find(item => item.id === id); card && !seen.has(card.id); card = revealingParent(state, card.id, order, nodeStore)) {
        seen.add(card.id)
        chain.push(card.id)
      }
      const revealed = chain.find(item => state.expanded.has(item))
      if (revealed) state.expanded.delete(revealed)
      else state.expanded.add(id)
      emitCard(state)
    }
    function isConfirmedCard(card) {
      return Boolean(card) && (card.status === undefined || card.status === null || card.status === 'committed')
    }
    function hasFullCardNode(cardId, order, nodeStore) {
      if (!cardId || !Array.isArray(order) || !nodeStore) return false
      for (const key of order) {
        const node = typeof nodeStore.get === 'function' ? nodeStore.get(key) : nodeStore[key]
        if (node?.kind === cardNodeKind && node.data?.full === true && node.data?.cardId === cardId) return true
      }
      return false
    }
    function qualifyingParents(state, id, order, nodeStore) {
      return state.cards.filter(card =>
        card && card.id !== id && Array.isArray(card.children) && card.children.includes(id) &&
        isConfirmedCard(card) && hasFullCardNode(card.id, order, nodeStore))
    }
    function isCardVisible(state, id, order, nodeStore, seen = new Set()) {
      if (seen.has(id)) return false
      const parents = qualifyingParents(state, id, order, nodeStore)
      if (!parents.length) return true
      const next = new Set(seen)
      next.add(id)
      return parents.some(parent => state.drilled.has(parent.id) && isCardVisible(state, parent.id, order, nodeStore, next))
    }
    function revealingParent(state, id, order, nodeStore) {
      const parents = qualifyingParents(state, id, order, nodeStore)
      return parents.find(parent => state.drilled.has(parent.id) && isCardVisible(state, parent.id, order, nodeStore)) || parents[0] || null
    }
    function isCardRevealed(state, id, order, nodeStore) {
      const seen = new Set()
      for (let card = state.cards.find(item => item.id === id); card && !seen.has(card.id); card = revealingParent(state, card.id, order, nodeStore)) {
        seen.add(card.id)
        if (state.expanded.has(card.id)) return true
      }
      return false
    }
    function expandedDescendantSeqs(state, card) {
      const seqs = new Set()
      const seen = new Set([card.id])
      const pending = [...(card.children || [])]
      while (pending.length) {
        const id = pending.pop()
        if (seen.has(id)) continue
        seen.add(id)
        const child = state.cards.find(item => item.id === id)
        if (!child) continue
        if (state.expanded.has(id)) for (const entry of child.entries || []) seqs.add(entry.seq)
        pending.push(...(child.children || []))
      }
      return seqs
    }
    function pruneHiddenState(state, order, nodeStore) {
      for (const card of state.cards) {
        if (isCardVisible(state, card.id, order, nodeStore)) continue
        state.drilled.delete(card.id)
        state.details.delete(card.id)
        state.expanded.delete(card.id)
      }
    }
    function toggleDrill(sessionId, id, order, nodeStore) {
      const state = cardSession(sessionId)
      if (state.drilled.has(id)) {
        state.drilled.delete(id)
        pruneHiddenState(state, order, nodeStore)
      } else state.drilled.add(id)
      emitCard(state)
      return state.drilled.has(id)
    }
    function toggleDetails(sessionId, id) {
      const state = cardSession(sessionId)
      if (state.details.has(id)) state.details.delete(id)
      else state.details.add(id)
      emitCard(state)
    }
    function extractCardId(text) {
      const match = /^(?:Context staging card |PTC evidence archived with )(cs-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(String(text || ''))
      return match ? match[1] : null
    }
    function parseReplacement(event) {
      const op = event?.surfaceOp
      if (!op || typeof op !== 'object' || op.op !== 'replace') return null
      let text = ''
      if (event.type === 'user/message') {
        if (event.data?.source?.kind !== 'context-staging') return null
        const content = event.data?.content
        if (Array.isArray(content) && content[0]?.type === 'text') text = content[0].text
      } else if (event.type === 'tool/result') {
        const content = event.data?.message?.content
        if (Array.isArray(content) && content[0]?.type === 'text') text = content[0].text
        if (!text) return null
      } else return null
      const cardId = extractCardId(text)
      if (!cardId) return null
      const full = text.startsWith(`Context staging card ${cardId}`)
      const parent = full && text.includes('\nChild cards: ')
      return {
        cardId, full, parent, replacement: event.seq,
        targetSeq: Number.isSafeInteger(op.startSeq) ? op.startSeq : event.seq,
        messageType: event.type,
      }
    }
    const cardNodeDefinition = {
      kind: 'context-staging-card-copy',
      target: 'chat',
      match(event) {
        const parsed = parseReplacement(event)
        return parsed ? { id: String(event.seq), role: 'start', exclusive: true } : null
      },
      start(_context, match) { return parseReplacement(match.event) },
      update(context) { return context.state },
      buildViewNode(context) {
        const data = context.state
        if (!data) return null
        return {
          key: context.key, id: context.id, kind: cardNodeKind, target: 'chat',
          anchorSeq: data.parent ? data.replacement : data.targetSeq,
          location: { kind: 'session' }, visibility: 'visible', data,
        }
      },
    }
    function entriesInRange(entries, range) {
      const set = new Set()
      if (!range) return set
      for (const entry of entries || []) if (entry.seq >= range.startSeq && entry.seq <= range.endSeq) set.add(entry.seq)
      return set
    }
    function entrySetForNode(card, data) {
      if (card.kind === 'parent' || data.parent) return new Set((card.entries || []).map(entry => entry.seq))
      const ranges = Array.isArray(card.ranges) && card.ranges.length ? card.ranges : [{ startSeq: card.entries?.[0]?.seq ?? 0, endSeq: card.entries?.[card.entries.length - 1]?.seq ?? 0 }]
      let range
      if (data.full) range = ranges.find(item => item.startSeq === data.targetSeq) || ranges[ranges.length - 1]
      else range = ranges.find(item => item.startSeq === data.targetSeq) || null
      return entriesInRange(card.entries, range)
    }
    function coversEntries(node, entrySet) {
      if (!node || node.kind === cardNodeKind) return false
      if (Number.isFinite(node.anchorSeq) && entrySet.has(node.anchorSeq)) return true
      if (node.kind === 'assistant-step') {
        const finalSeq = node.data?.finalNode?.seq
        if (Number.isSafeInteger(finalSeq) && entrySet.has(finalSeq)) return true
      }
      if (node.kind === 'tool-call') {
        const root = node.data?.root
        if (root && Number.isSafeInteger(root.seq) && entrySet.has(root.seq)) return true
        if (Array.isArray(root?.subCalls) && root.subCalls.some(item => Number.isSafeInteger(item?.seq) && entrySet.has(item.seq))) return true
      }
      const dataSeq = node.data?.seq
      return Number.isSafeInteger(dataSeq) && entrySet.has(dataSeq)
    }
    function hiddenKeysFor(order, nodeStore, entrySet) {
      const hidden = new Set()
      if (!entrySet || entrySet.size === 0 || !order || !nodeStore) return hidden
      for (const key of order) {
        const candidate = nodeStore.get(key)
        if (!candidate || candidate.kind === cardNodeKind) continue
        if (coversEntries(candidate, entrySet)) hidden.add(key)
      }
      for (const key of order) {
        const candidate = nodeStore.get(key)
        if (candidate?.kind !== 'turn-process') continue
        const location = candidate.location
        if (!location || (location.kind !== 'turn' && location.kind !== 'step')) continue
        const turn = location.turn.turn
        let remaining = false
        for (const otherKey of order) {
          const other = nodeStore.get(otherKey)
          if (!other || other.kind === 'turn-process' || other.kind === 'turn-tail') continue
          const otherLocation = other.location
          if (!otherLocation || (otherLocation.kind !== 'turn' && otherLocation.kind !== 'step') || otherLocation.turn.turn !== turn) continue
          if (!hidden.has(otherKey)) { remaining = true; break }
        }
        if (!remaining) hidden.add(key)
      }
      return hidden
    }
    function cssAttr(value) { return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') }
    function hiddenCss(sessionId, keys) {
      if (!keys || !keys.size) return ''
      const scope = `[data-conversation-session="${cssAttr(sessionId)}"]`
      return [...keys].filter(key => !key.includes(':context-staging-card-copy:')).map(key => `${scope} [data-chat-node-key="${cssAttr(key)}"]{display:none !important;}`).join('')
    }
    function formatNumber(value) {
      return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(value)
    }
    function formatRatio(value) {
      return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value * 100) + '%'
    }
    function shortConclusion(text) {
      const lines = String(text || '').split('\n').map(line => line.trim()).filter(Boolean)
      if (!lines.length) return ''
      return lines.slice(0, 3).join('\n') + (lines.length > 3 ? '…' : '')
    }
    function cardDomId(sessionId, id) {
      return `dsh-context-staging-card-${encodeURIComponent(sessionId)}-${encodeURIComponent(id)}`
    }
    function prefersReducedMotion() {
      return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    }
    function CardView(props) {
      const { node, sessionId, useChat, t } = props
      const data = node?.data || {}
      const cardId = data.cardId || ''
      const sid = sessionId || ''
      const [, setRevision] = useState(0)
      const [notice, setNotice] = useState(null)
      const requestRef = useRef(null)
      useEffect(() => subscribeCardSession(sid, () => setRevision(value => value + 1)), [sid])
      const state = cardSession(sid)
      useEffect(() => {
        if (!sid || !cardId) return
        if (state.status === 'idle') void refreshCards(sid)
        else if (state.status === 'ready' && !state.cards.some(card => card.id === cardId) && requestRef.current !== cardId) {
          requestRef.current = cardId
          void refreshCards(sid, true)
        }
      }, [sid, cardId, state.status, state.cards])
      const order = typeof useChat === 'function' ? useChat(snapshot => snapshot.order) : undefined
      const nodeStore = typeof useChat === 'function' ? useChat(snapshot => snapshot.nodes) : undefined
      const lastFullReplacement = () => {
        if (!order || !nodeStore) return null
        const fulls = order.map(key => nodeStore.get(key)).filter(item => item?.kind === cardNodeKind && item.data?.full)
        return fulls.at(-1)?.data?.replacement ?? null
      }
      if (!cardId) return null
      if (state.status === 'error') {
        if (!data.full) return null
        const last = lastFullReplacement()
        if (last !== null && last !== data.replacement) return null
        return h('div', { className: 'dsh-cs-wrap', 'data-context-staging-node': 'error' },
          h('style', null, cardStyles),
          h('section', { className: 'dsh-cs-card dsh-cs-error', role: 'status' },
            h('div', { className: 'dsh-cs-error-text' }, t('loadError')),
            h('button', { type: 'button', className: 'dsh-cs-btn', onClick: () => void refreshCards(sid, true) }, t('retry'))))
      }
      if (state.status !== 'ready') return null
      const card = state.cards.find(item => item.id === cardId)
      if (!card) {
        if (!data.full) return null
        if (!isCardVisible(state, cardId, order, nodeStore)) return null
        if (state.cards.length === 0) {
          const last = lastFullReplacement()
          if (last !== null && last !== data.replacement) return null
        }
        return h('div', { className: 'dsh-cs-wrap', 'data-context-staging-node': 'missing' },
          h('style', null, cardStyles),
          h('section', { className: 'dsh-cs-card dsh-cs-error', role: 'status', 'data-context-staging-card': cardId },
            h('div', { className: 'dsh-cs-error-text' }, t('missingCard'))))
      }
      if (!isCardVisible(state, cardId, order, nodeStore)) return null
      const parent = revealingParent(state, cardId, order, nodeStore)
      const isChild = Boolean(parent)
      const isParentCard = card.kind === 'parent' || data.parent
      if (!data.full && (state.mode !== 'fold' || isParentCard)) return null
      const confirmed = isConfirmedCard(card)
      const expanded = isCardRevealed(state, card.id, order, nodeStore)
      const hasChildren = Array.isArray(card.children) && card.children.length > 0
      const canDrill = hasChildren && confirmed && hasFullCardNode(card.id, order, nodeStore)
      const drilled = state.drilled.has(card.id)
      const entrySet = (card.kind === 'parent' || data.parent)
        ? new Set((card.entries || []).map(entry => entry.seq))
        : entrySetForNode(card, data)
      let hidden = new Set()
      if (!isChild && confirmed && state.mode === 'fold' && !expanded) {
        const remaining = new Set(entrySet)
        for (const seq of expandedDescendantSeqs(state, card)) remaining.delete(seq)
        hidden = hiddenKeysFor(order, nodeStore, remaining)
      }
      const style = cardStyles + (isChild ? '' : hiddenCss(sid, hidden))

      const title = card.title || t('titleFallback')
      const conclusion = shortConclusion(card.conclusion) || t('noConclusion')
      const benefitText = card.benefit
        ? t('benefit', { before: formatNumber(card.benefit.before), after: formatNumber(card.benefit.after), saved: formatNumber(card.benefit.saved), ratio: card.benefit.ratio === null ? '—' : formatRatio(card.benefit.ratio) })
        : t('noBenefit')
      const statusNotice = card.status && card.status !== 'committed'
        ? t(card.status === 'unknown' ? 'statusUnknown' : card.status === 'pending' ? 'statusPending' : 'statusUnsubmitted')
        : null
      function revealOriginal() {
        const keys = [...(isChild ? hiddenKeysFor(order, nodeStore, entrySet) : hidden)]
        const willExpand = !expanded
        toggleExpanded(sid, card.id, order, nodeStore)
        if (!willExpand || !keys.length) return
        const findFirst = () => {
          const root = document.querySelector(`[data-conversation-session="${cssAttr(sid)}"]`)
          if (!root) return null
          for (const key of keys) {
            const element = root.querySelector(`[data-chat-node-key="${cssAttr(key)}"]`)
            if (element) return element
          }
          return null
        }
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const element = findFirst()
          if (element) element.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
        }))
      }
      function toggleDrillView() {
        const opened = toggleDrill(sid, card.id, order, nodeStore)
        if (!opened) return
        const childIds = card.children || []
        const findFirstChild = () => childIds.map(id => document.getElementById(cardDomId(sid, id))).find(Boolean) || null
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const element = findFirstChild()
          if (element) element.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
        }))
      }
      function backToParent() {
        if (!parent) return
        const target = document.getElementById(cardDomId(sid, parent.id))
        if (!target) { setNotice(t('jumpMissing')); return }
        target.focus({ preventScroll: true })
        target.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
        setNotice(null)
      }
      const drillControl = canDrill
        ? h('button', { type: 'button', className: 'dsh-cs-btn', 'aria-expanded': drilled, onClick: toggleDrillView }, drilled ? t('collapseChildren') : t('drillChildren', { count: card.children.length }))
        : null
      if (!data.full) {
        const jump = () => {
          const target = document.getElementById(cardDomId(sid, card.id))
          if (!target) { setNotice(t('jumpMissing')); return }
          target.focus({ preventScroll: true })
          target.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
          setNotice(null)
        }
        return h('div', { className: 'dsh-cs-wrap', 'data-context-staging-node': 'bar' },
          h('style', null, style),
          h('div', { className: 'dsh-cs-bar', role: 'group', 'aria-label': `${t('foldedBar')}: ${title}`, 'data-context-staging-card': card.id, 'data-context-staging-bar': card.id },
            h('span', { className: 'dsh-cs-badge' }, t('foldedBar')),
            h('span', { className: 'dsh-cs-bar-title' }, title),
            h('code', { className: 'dsh-cs-id' }, card.id),
            h('span', { className: 'dsh-cs-bar-conclusion', title: card.conclusion }, conclusion),
            h('button', { type: 'button', className: 'dsh-cs-btn dsh-cs-btn-primary', onClick: jump }, t('jump')),
            h('button', { type: 'button', className: 'dsh-cs-btn', 'aria-expanded': expanded, onClick: revealOriginal }, isChild ? (expanded ? t('hideOriginal') : t('jumpOriginal')) : (expanded ? t('collapse') : t('expand'))),
            isChild ? h('button', { type: 'button', className: 'dsh-cs-btn', onClick: backToParent }, t('backParent')) : null,
            statusNotice ? h('span', { className: 'dsh-cs-notice', role: 'status' }, statusNotice) : null,
            notice ? h('span', { className: 'dsh-cs-notice', role: 'status' }, notice) : null))
      }
      if (isChild && !state.details.has(card.id)) {
        return h('div', { className: 'dsh-cs-wrap', 'data-context-staging-node': 'child' },
          h('style', null, style),
          h('section', { id: cardDomId(sid, card.id), tabIndex: -1, className: 'dsh-cs-card dsh-cs-child', role: 'group', 'aria-label': title,
            'data-context-staging-card': card.id, 'data-card-kind': card.kind, 'data-context-staging-node': 'child', 'data-context-staging-collapsed': 'true' },
            h('header', { className: 'dsh-cs-head' },
              h('div', { className: 'dsh-cs-heading' },
                h('span', { className: 'dsh-cs-kind' }, t(`kind.${card.kind}`)),
                h('span', { className: 'dsh-cs-title' }, title),
                h('code', { className: 'dsh-cs-id' }, card.id)),
              h('div', { className: 'dsh-cs-controls' },
                h('button', { type: 'button', className: 'dsh-cs-btn', 'aria-expanded': false, onClick: () => toggleDetails(sid, card.id) }, t('expandDetails')),
                drillControl,
                h('button', { type: 'button', className: 'dsh-cs-btn', 'aria-expanded': expanded, onClick: revealOriginal }, expanded ? t('hideOriginal') : t('jumpOriginal')),
                h('button', { type: 'button', className: 'dsh-cs-btn', onClick: backToParent }, t('backParent')))),
            h('div', { className: 'dsh-cs-minimal-row' },
              h('span', { className: 'dsh-cs-short', title: card.conclusion }, conclusion),
              h('span', { className: 'dsh-cs-mini-metric' }, t('savedShort', { saved: card.benefit ? formatNumber(card.benefit.saved) : '—' })),
              h('span', { className: 'dsh-cs-mini-metric' }, t('children', { count: card.childCount })),
              h('span', { className: 'dsh-cs-mini-metric' }, t('riskCount', { count: card.carry.length }))),
            statusNotice ? h('span', { className: 'dsh-cs-notice', role: 'status' }, statusNotice) : null,
            notice ? h('span', { className: 'dsh-cs-notice', role: 'status' }, notice) : null))
      }
      const controls = isChild
        ? h('div', { className: 'dsh-cs-controls' },
            h('button', { type: 'button', className: 'dsh-cs-btn', 'aria-expanded': true, onClick: () => toggleDetails(sid, card.id) }, t('collapseDetails')),
            drillControl,
            h('button', { type: 'button', className: 'dsh-cs-btn', 'aria-expanded': expanded, onClick: revealOriginal }, expanded ? t('hideOriginal') : t('jumpOriginal')),
            h('button', { type: 'button', className: 'dsh-cs-btn', onClick: backToParent }, t('backParent')))
        : h('div', { className: 'dsh-cs-controls' },
            h('button', { type: 'button', className: 'dsh-cs-btn', 'aria-pressed': state.minimal, onClick: () => toggleMinimal(sid) }, state.minimal ? t('standard') : t('minimal')),
            h('button', { type: 'button', className: 'dsh-cs-btn', onClick: () => switchMode(sid) }, state.mode === 'fold' ? t('showOriginals') : t('foldOriginals')),
            h('button', { type: 'button', className: 'dsh-cs-btn dsh-cs-btn-primary', 'aria-expanded': expanded, onClick: revealOriginal }, expanded ? t('collapse') : t('expand')),
            drillControl)
      const body = !isChild && state.minimal
        ? h('div', { className: 'dsh-cs-minimal-row' },
            h('span', { className: 'dsh-cs-short', title: card.conclusion }, conclusion),
            h('span', { className: 'dsh-cs-mini-metric' }, t('savedShort', { saved: card.benefit ? formatNumber(card.benefit.saved) : '—' })),
            h('span', { className: 'dsh-cs-mini-metric' }, t('children', { count: card.childCount })),
            h('span', { className: 'dsh-cs-mini-metric' }, t('riskCount', { count: card.carry.length })),
            statusNotice ? h('span', { className: 'dsh-cs-notice', role: 'status' }, statusNotice) : null)
        : h(Fragment, null,
            statusNotice ? h('p', { className: 'dsh-cs-notice', role: 'status' }, statusNotice) : null,
            h('p', { className: 'dsh-cs-conclusion', title: card.conclusion }, conclusion),
            h('div', { className: 'dsh-cs-risks' },
              h('span', { className: 'dsh-cs-label' }, t('risks')),
              card.carry.length
                ? h('ul', null, ...card.carry.map((fact, index) => h('li', { key: index }, fact)))
                : h('span', { className: 'dsh-cs-muted' }, ' · ' + t('none'))),
            h('div', { className: 'dsh-cs-stats' },
              h('span', { className: 'dsh-cs-benefit' }, h('span', { className: 'dsh-cs-label' }, t('net') + ' '), benefitText),
              h('span', { className: 'dsh-cs-children' }, t('children', { count: card.childCount })),
              h('span', { className: 'dsh-cs-events' }, t('events', { count: (card.entries || []).length }))),
            card.children?.length ? h('div', { className: 'dsh-cs-childlist' }, t('childList') + card.children.join(', ')) : null)
      return h('div', { className: 'dsh-cs-wrap', 'data-context-staging-node': 'full' },
        h('style', null, style),
        h('section', { id: cardDomId(sid, card.id), tabIndex: -1, className: `dsh-cs-card${!isChild && state.minimal ? ' dsh-cs-minimal' : ''}${isChild ? ' dsh-cs-child' : ''}`, role: 'group', 'aria-label': title, 'data-context-staging-card': card.id, 'data-card-kind': card.kind, 'data-context-staging-node': 'full' },
          h('header', { className: 'dsh-cs-head' },
            h('div', { className: 'dsh-cs-heading' },
              h('span', { className: 'dsh-cs-kind' }, t(`kind.${card.kind}`)),
              h('span', { className: 'dsh-cs-title' }, title),
              h('code', { className: 'dsh-cs-id' }, card.id)),
            controls),
          body))
    }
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
        ctx.effect(() => ctx.locale.register(cardsLocale, cardDictionaries))
        ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: 'context-staging-storage', order: 95, locale }, StorageRow))
        ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: cardNodeKind, locale: cardsLocale }, CardView))
        ctx.inject(['uiConversation'], scope => {
          scope.effect(() => scope.uiConversation.events.register(cardNodeDefinition))
        })
      },
    }
  },
})
