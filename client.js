window.__ModuleLoader__.load({
  id: 'dsh-context-staging',
  factory(require) {
    const { Fragment, createElement: h, useCallback, useEffect, useId, useRef, useState } = require('react')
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
        remove: 'Delete plugin data', cancel: 'Cancel', confirm: 'Confirm deletion',
        warning: 'Saved cards and snapshots for this session will no longer be recoverable through Context Staging. DSH history and Spill files are retained.',
        description: 'Counts saved plugin content in bytes. Freed SQLite space can be reused by the plugin.',
      },
      zh: {
        title: '上下文暂存占用', refresh: '刷新', total: '总占用', session: '会话 ID', usage: '占用明细', action: '操作',
        cardBytes: '卡片与引用', snapshotBytes: '展示快照', indexBytes: '搜索索引', vectorBytes: '向量',
        empty: '暂无已保存的上下文暂存数据。', loading: '正在读取存储占用…', deleting: '正在删除该会话的插件数据…', loadError: '无法读取存储占用。',
        deleteError: '无法完成删除请求，请刷新以核对存储占用。', deleted: '已删除该会话的插件数据。',
        remove: '删除插件数据', cancel: '取消', confirm: '确认删除',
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
        childList: 'Child cards: ', shortSaved: 'Saved {saved} Token',
        openPanel: 'Open in sidebar',
        panelUnavailable: 'The sidebar panel is unavailable. The card and native chat remain usable.',
        panelTitle: 'Context staging',
        panelDescription: 'Search cards in this session and read archived evidence without adding to the model request.',
        panelSearchLabel: 'Search this session',
        panelSearchPlaceholder: 'ID, title, keyword, task or carry',
        panelKindFilter: 'Card type', panelTaskFilter: 'Task', panelAll: 'All',
        panelRefresh: 'Refresh', panelRetry: 'Retry',
        panelResultCount: 'Showing {count} of {total} cards',
        panelCardsList: 'Saved cards in this session',
        panelSearchLoading: 'Searching cards…',
        panelLoadError: 'Context staging cards are unavailable in the sidebar. Native chat remains usable.',
        panelEmpty: 'No saved cards in this session.', panelNoMatches: 'No cards match these filters.',
        panelSelectedHidden: 'The selected card is outside the current filter results; its details remain below.',
        panelLoadingCard: 'Loading the selected card…',
        panelCardDetails: 'Card details', panelTask: 'Task', panelRange: 'Session events',
        panelDecision: 'Conclusion', panelChildren: 'Child cards', panelOpenParent: 'Open parent card',
        panelParentHint: 'A merged card keeps the conclusion and ownership. Open its child cards to read the evidence step by step.',
        panelEvidence: 'Archived evidence', panelSource: 'Evidence source', panelSourceLabel: '{seq} · {type}',
        panelBlock: 'Block', panelPrevBlock: 'Previous block', panelNextBlock: 'Next block',
        panelBlockStatus: 'Block {block} / {total}',
        panelStartLine: 'Start line', panelLineCount: 'Lines per range', panelLoadRange: 'Load range',
        panelPrevRange: 'Previous range', panelNextRange: 'Next range',
        panelRangeStatus: 'Lines {start}–{end} of {total}',
        panelLineInputError: 'Enter a whole start line and a line count from 1 to 200.',
        panelEvidenceLoading: 'Loading evidence range…',
        panelEvidenceError: 'Could not load this evidence range. Native chat remains usable.',
        panelRangeError: 'The requested line range or block is outside the stored evidence.',
        panelSourceMissing: 'The requested evidence source is not part of this card.',
        panelNoEvidence: 'This card has no displayable evidence. Open its child cards instead.',
        panelSnapshotMissing: 'The saved display snapshot is missing. This evidence cannot be recovered from another source.',
        panelReferenceUnavailable: 'The original session record is changed or unavailable, so this display reference cannot be verified.',
        panelCardMissing: 'This card is missing, was reclaimed, or belongs to another session. Its evidence cannot be read and no other source is substituted for it.',
        originSnapshot: 'Display snapshot', originSessionReference: 'Verified session record',
        panelSnapshotNote: 'These are the displayed bytes saved when the stage was confirmed. They may include official omission notices; they are not the current file.',
        panelReferenceNote: 'This displayed snapshot is resolved from the original event in this session and checked by SHA-256.',
        panelTemporaryTitle: 'Official temporary full text',
        panelTemporaryNote: 'The text above is only the saved displayed snapshot. DSH manages the temporary full text separately; this panel does not read the locator or bypass permissions. To retrieve it, follow the official hint with native tools:',
        panelTemporaryMissingNote: 'If DSH has expired or reclaimed that temporary file, the panel cannot detect or restore it and will not substitute a current file.',
        panelCopyHint: 'Copy official hint', panelCopiedHint: 'Official hint copied',
        panelCopyFailed: 'Could not copy. Select the official hint text to copy it.',
        panelWrap: 'Wrap long lines', panelReadOnlyHint: 'Sidebar browsing does not add content to the model request or change chat scroll position.',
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
        childList: '子卡片：', shortSaved: '节省 {saved} Token',
        openPanel: '在侧栏查看',
        panelUnavailable: '侧栏面板不可用，卡片与原生聊天仍可使用。',
        panelTitle: '上下文暂存',
        panelDescription: '在当前会话搜索卡片并查看历史证据，不增加模型请求内容。',
        panelSearchLabel: '搜索当前会话',
        panelSearchPlaceholder: 'ID、标题、关键词、任务或保留事项',
        panelKindFilter: '卡片类型', panelTaskFilter: '任务', panelAll: '全部',
        panelRefresh: '刷新', panelRetry: '重试',
        panelResultCount: '显示 {count} / {total} 张卡片',
        panelCardsList: '当前会话已保存卡片',
        panelSearchLoading: '正在搜索卡片…',
        panelLoadError: '侧栏暂时无法读取卡片索引，原生聊天仍可继续。',
        panelEmpty: '当前会话没有已保存的卡片。', panelNoMatches: '没有匹配这些条件的卡片。',
        panelSelectedHidden: '当前筛选结果未包含已选卡片，下方仍显示其详情。',
        panelLoadingCard: '正在读取已选卡片…',
        panelCardDetails: '卡片详情', panelTask: '任务', panelRange: '会话事件',
        panelDecision: '结论', panelChildren: '子卡片', panelOpenParent: '打开父卡片',
        panelParentHint: '合并父卡片只保存结论与归属。请打开子卡片逐层查看证据。',
        panelEvidence: '历史证据', panelSource: '证据来源', panelSourceLabel: '{seq} · {type}',
        panelBlock: '文本块', panelPrevBlock: '上一块', panelNextBlock: '下一块',
        panelBlockStatus: '第 {block} / {total} 块',
        panelStartLine: '起始行', panelLineCount: '每段行数', panelLoadRange: '加载范围',
        panelPrevRange: '上一段', panelNextRange: '下一段',
        panelRangeStatus: '第 {start}–{end} 行，共 {total} 行',
        panelLineInputError: '请输入整数起始行，以及 1 到 200 的行数。',
        panelEvidenceLoading: '正在加载这段证据…',
        panelEvidenceError: '这段证据暂时无法加载，原生聊天仍可继续。',
        panelRangeError: '请求的行范围或文本块超出已保存的证据。',
        panelSourceMissing: '请求的证据来源不属于这张卡片。',
        panelNoEvidence: '这张卡片没有可显示的原文，请打开子卡片查看。',
        panelSnapshotMissing: '保存的展示快照已缺失，无法从其他来源恢复这段证据。',
        panelReferenceUnavailable: '原会话记录已变化或不可读，无法核验这条展示引用。',
        panelCardMissing: '卡片不存在、已被回收或不属于当前会话，无法回读其证据，也不会用其他来源替代。',
        originSnapshot: '展示快照', originSessionReference: '已核验会话记录',
        panelSnapshotNote: '这是确认收起时保存的展示内容，可能包含官方省略提示，不等于当前文件。',
        panelReferenceNote: '该展示内容按原会话事件与 SHA-256 校验后读取，仅限当前会话。',
        panelTemporaryTitle: '官方临时全文',
        panelTemporaryNote: '上方仅为保存的展示快照。官方临时全文由 DSH 单独管理，本面板不会读取定位符或绕过权限。如需取回，请按官方提示使用原生工具：',
        panelTemporaryMissingNote: '若官方临时文件已过期或被清理，本面板既无法探测也无法恢复，不会用当前文件冒充。',
        panelCopyHint: '复制官方提示', panelCopiedHint: '已复制官方提示',
        panelCopyFailed: '无法复制，请手动选中官方提示文本。',
        panelWrap: '自动换行', panelReadOnlyHint: '侧栏浏览不会向模型请求追加内容，也不会改动聊天阅读位置。',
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
        state = { status: 'idle', cards: [], error: null, revision: 0, listeners: new Set(), generation: 0, minimal: false, mode: 'fold', expanded: new Set() }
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
    function toggleExpanded(sessionId, id) {
      const state = cardSession(sessionId)
      if (state.expanded.has(id)) state.expanded.delete(id)
      else state.expanded.add(id)
      emitCard(state)
    }
    function parentOfCard(state, id) {
      return state.cards.find(card => Array.isArray(card.children) && card.children.includes(id)) || null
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
      if (!cardId) return null
      if (state.status === 'error') {
        if (!data.full) return null
        return h('div', { className: 'dsh-cs-wrap', 'data-context-staging-node': 'error' },
          h('style', null, cardStyles),
          h('section', { className: 'dsh-cs-card dsh-cs-error', role: 'status' },
            h('div', { className: 'dsh-cs-error-text' }, t('loadError')),
            h('button', { type: 'button', className: 'dsh-cs-btn', onClick: () => void refreshCards(sid, true) }, t('retry'))))
      }
      if (state.status !== 'ready') return null
      const card = state.cards.find(item => item.id === cardId)
      if (!card) return null
      if (parentOfCard(state, cardId)) return null
      const isParent = card.kind === 'parent' || data.parent
      if (!data.full && (state.mode !== 'fold' || isParent)) return null
      const expanded = state.expanded.has(card.id)
      const entrySet = state.mode === 'fold' && !expanded ? entrySetForNode(card, data) : new Set()
      const hidden = state.mode === 'fold' && !expanded ? hiddenKeysFor(order, nodeStore, entrySet) : new Set()
      const style = cardStyles + hiddenCss(sid, hidden)
      const title = card.title || t('titleFallback')
      const conclusion = shortConclusion(card.conclusion) || t('noConclusion')
      const benefitText = card.benefit
        ? t('benefit', { before: formatNumber(card.benefit.before), after: formatNumber(card.benefit.after), saved: formatNumber(card.benefit.saved), ratio: card.benefit.ratio === null ? '—' : formatRatio(card.benefit.ratio) })
        : t('noBenefit')
      function revealOriginal() {
        const keys = [...hidden]
        const willExpand = !expanded
        toggleExpanded(sid, card.id)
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
            h('button', { type: 'button', className: 'dsh-cs-btn', 'aria-expanded': expanded, onClick: revealOriginal }, expanded ? t('collapse') : t('expand')),
            notice ? h('span', { className: 'dsh-cs-notice', role: 'status' }, notice) : null))
      }
      const controls = h('div', { className: 'dsh-cs-controls' },
        h('button', { type: 'button', className: 'dsh-cs-btn', 'aria-pressed': state.minimal, onClick: () => toggleMinimal(sid) }, state.minimal ? t('standard') : t('minimal')),
        h('button', { type: 'button', className: 'dsh-cs-btn', onClick: () => switchMode(sid) }, state.mode === 'fold' ? t('showOriginals') : t('foldOriginals')),
        h('button', { type: 'button', className: 'dsh-cs-btn dsh-cs-btn-primary', 'aria-expanded': expanded, onClick: revealOriginal }, expanded ? t('collapse') : t('expand')),
        h('button', { type: 'button', className: 'dsh-cs-btn', onClick: () => {
          if (!openSidebarPanel(card.id)) setNotice(t('panelUnavailable'))
          else setNotice(null)
        } }, t('openPanel')))
      const body = state.minimal
        ? h('div', { className: 'dsh-cs-minimal-row' },
            h('span', { className: 'dsh-cs-short', title: card.conclusion }, conclusion),
            h('span', { className: 'dsh-cs-mini-metric' }, t('savedShort', { saved: card.benefit ? formatNumber(card.benefit.saved) : '—' })),
            h('span', { className: 'dsh-cs-mini-metric' }, t('children', { count: card.childCount })),
            h('span', { className: 'dsh-cs-mini-metric' }, t('riskCount', { count: card.carry.length })))
        : h(Fragment, null,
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
        h('section', { id: cardDomId(sid, card.id), tabIndex: -1, className: `dsh-cs-card${state.minimal ? ' dsh-cs-minimal' : ''}`, role: 'group', 'aria-label': title, 'data-context-staging-card': card.id, 'data-card-kind': card.kind },
          h('header', { className: 'dsh-cs-head' },
            h('div', { className: 'dsh-cs-heading' },
              h('span', { className: 'dsh-cs-kind' }, t(`kind.${card.kind}`)),
              h('span', { className: 'dsh-cs-title' }, title),
              h('code', { className: 'dsh-cs-id' }, card.id)),
            controls),
          notice ? h('div', { className: 'dsh-cs-notice', role: 'status' }, notice) : null,
          body))
    }

        const panelKind = 'context-staging-panel'
        const panelTypeId = 'dsh-context-staging/panel'
        const evidenceEndpoint = '/api/context-staging/evidence'
        let panelOpener = null
    function openSidebarPanel(cardId) {
      if (!panelOpener) return false
      try { panelOpener(cardId); return true } catch { return false }
        }
        const panelStyles = `
      .dsh-cs-panel { display: flex; flex-direction: column; gap: 10px; padding: 12px; box-sizing: border-box; min-width: 0; height: 100%; max-height: 100%; min-height: 0; overflow-y: auto; font-size: 13px; line-height: 1.45; color: var(--dsw-alias-label-primary, #1f2430); }
          .dsh-cs-panel *, .dsh-cs-panel *::before, .dsh-cs-panel *::after { box-sizing: border-box; }
          .cs-panel-box { background: var(--dsw-alias-bg-layer-1, #ffffff); border: 1px solid var(--dsw-alias-border-l2, #d7dce5); border-radius: 12px; box-shadow: 3px 3px 0 var(--dsw-alias-border-l2, #d7dce5); padding: 10px 12px; min-width: 0; }
          .cs-panel-search { border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #3b6ef5) 38%, var(--dsw-alias-border-l2, #d7dce5)); }
          .cs-panel-detail { border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #3b6ef5) 24%, var(--dsw-alias-border-l2, #d7dce5)); }
          .cs-panel-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
          .cs-panel-title { margin: 0; font-size: 15px; font-weight: 700; }
          .cs-panel-desc { margin: 2px 0 0; font-size: 12px; color: var(--dsw-alias-label-secondary, #596273); }
          .cs-panel-hint { margin: 8px 0 0; font-size: 11px; color: var(--dsw-alias-label-secondary, #596273); }
          .cs-panel-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
          .cs-panel-field-wide { margin-top: 10px; }
          .cs-panel-label { font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-secondary, #596273); }
          .cs-panel-input { width: 100%; min-width: 0; font: inherit; font-size: 12px; color: inherit; background: var(--dsw-alias-bg-layer-1, #ffffff); border: 1px solid var(--dsw-alias-border-l2, #cfd6e3); border-radius: 8px; padding: 6px 8px; line-height: 1.4; }
          .cs-panel-input:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #3b6ef5); outline-offset: 1px; }
          .cs-panel-filters { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 8px; }
          .cs-panel-filters select { height: 32px; padding-top: 3px; padding-bottom: 3px; }
          .cs-panel-btn { font: inherit; font-size: 12px; color: var(--dsw-alias-label-primary, #1f2430); background: var(--dsw-alias-bg-layer-2, #f5f7fb); cursor: pointer; border: 1px solid var(--dsw-alias-border-l2, #cfd6e3); border-radius: 8px; padding: 4px 9px; line-height: 1.45; box-shadow: 1.5px 1.5px 0 var(--dsw-alias-border-l2, #d7dce5); }
          .cs-panel-btn:hover { border-color: var(--dsw-alias-state-business-primary, #3b6ef5); }
          .cs-panel-btn:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #3b6ef5); outline-offset: 1px; }
          .cs-panel-btn:disabled { opacity: .5; cursor: default; box-shadow: none; }
          .cs-panel-btn.is-active { border-color: var(--dsw-alias-state-business-primary, #3b6ef5); background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #3b6ef5) 12%, var(--dsw-alias-bg-layer-1, #fff)); }
          .cs-panel-listhead { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
          .cs-panel-count { font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
          .cs-panel-status { margin: 4px 0; font-size: 12px; color: var(--dsw-alias-label-secondary, #596273); }
          .cs-panel-alert { border: 1px solid var(--dsw-alias-state-warn-primary, #d98b16); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d98b16) 9%, transparent); border-radius: 8px; padding: 8px 10px; font-size: 12px; }
          .cs-panel-alert p { margin: 0 0 6px; }
          .cs-panel-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; max-height: min(230px, 32vh); overflow-y: auto; }
          .cs-panel-listitem { width: 100%; display: flex; flex-direction: column; gap: 3px; text-align: start; font: inherit; color: inherit; background: var(--dsw-alias-bg-layer-2, #f7f9fc); border: 1px solid var(--dsw-alias-border-l2, #d7dce5); border-radius: 8px; padding: 6px 8px; cursor: pointer; min-width: 0; }
          .cs-panel-listitem:hover { border-color: var(--dsw-alias-state-business-primary, #3b6ef5); }
          .cs-panel-listitem:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #3b6ef5); outline-offset: 1px; }
          .cs-panel-listitem.is-selected { border-color: var(--dsw-alias-state-business-primary, #3b6ef5); background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #3b6ef5) 9%, var(--dsw-alias-bg-layer-1, #fff)); box-shadow: 2px 2px 0 color-mix(in srgb, var(--dsw-alias-state-business-primary, #3b6ef5) 35%, transparent); }
          .cs-panel-list-row { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 8px; min-width: 0; }
          .cs-panel-kind { font-size: 10px; font-weight: 700; border: 1px solid currentColor; border-radius: 999px; padding: 0 6px; white-space: nowrap; color: var(--dsw-alias-state-business-primary, #2f5bd3); background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #3b6ef5) 10%, transparent); }
          .cs-panel-kind-parent { color: var(--dsw-alias-state-warn-label, #a86508); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d98b16) 12%, transparent); }
          .cs-panel-kind-phase { color: var(--dsw-alias-state-success-primary, #1f7a5a); background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1f9d6b) 12%, transparent); }
          .cs-panel-listtitle { font-weight: 650; font-size: 13px; overflow-wrap: anywhere; }
          .cs-panel-listid { font-size: 11px; color: var(--dsw-alias-label-secondary, #596273); overflow-wrap: anywhere; }
          .cs-panel-snippet { font-size: 12px; color: var(--dsw-alias-label-secondary, #596273); white-space: pre-wrap; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
          .cs-panel-meta { font-size: 11px; color: var(--dsw-alias-label-secondary, #596273); overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
          .cs-panel-cardhead { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; }
          .cs-panel-cardtitle { font-size: 15px; font-weight: 700; overflow-wrap: anywhere; }
          .cs-panel-id { font-size: 11px; color: var(--dsw-alias-label-secondary, #596273); overflow-wrap: anywhere; }
          .cs-panel-section { margin-top: 9px; padding-top: 9px; border-top: 1px solid color-mix(in srgb, var(--dsw-alias-border-l2, #d7dce5) 65%, transparent); min-width: 0; }
          .cs-panel-section-title { margin: 0 0 4px; font-size: 12px; font-weight: 700; }
          .cs-panel-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13px; }
          .cs-panel-list-facts { margin: 4px 0 0; padding-inline-start: 18px; font-size: 12px; }
          .cs-panel-inline { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
          .cs-panel-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
          .cs-panel-callout { margin-top: 6px; padding: 7px 9px; border-left: 3px solid var(--dsw-alias-state-warn-primary, #d98b16); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d98b16) 8%, transparent); border-radius: 6px; font-size: 12px; }
          .cs-panel-callout p { margin: 0 0 4px; }
          .cs-panel-callout code { display: block; white-space: pre-wrap; overflow-wrap: anywhere; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; background: var(--dsw-alias-bg-layer-1, #fff); border: 1px solid var(--dsw-alias-border-l2, #d7dce5); border-radius: 6px; padding: 6px; margin: 4px 0; }
          .cs-panel-origin { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin-bottom: 4px; }
          .cs-panel-badge { font-size: 10px; font-weight: 700; border-radius: 999px; padding: 1px 7px; border: 1px solid currentColor; white-space: nowrap; }
          .cs-panel-badge-snapshot { color: var(--dsw-alias-state-business-primary, #2f5bd3); background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #3b6ef5) 10%, transparent); }
          .cs-panel-badge-reference { color: var(--dsw-alias-state-success-primary, #1f7a5a); background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1f9d6b) 12%, transparent); }
          .cs-panel-note { font-size: 11px; color: var(--dsw-alias-label-secondary, #596273); margin: 2px 0 4px; }
          .cs-panel-sourcebar { display: flex; flex-wrap: wrap; align-items: end; gap: 6px 8px; }
          .cs-panel-sourcebar .cs-panel-field { flex: 1 1 160px; }
          .cs-panel-blockbar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 6px; }
          .cs-panel-rangeform { display: flex; flex-wrap: wrap; align-items: end; gap: 6px 8px; margin-top: 8px; }
          .cs-panel-rangeform .cs-panel-field { flex: 1 1 86px; min-width: 78px; }
          .cs-panel-rangebtns { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
          .cs-panel-rangeinfo { font-size: 11px; color: var(--dsw-alias-label-secondary, #596273); margin: 6px 0 0; font-variant-numeric: tabular-nums; }
          .cs-panel-evidence-text { margin: 6px 0 0; padding: 9px 10px; max-height: 44vh; overflow: auto; border: 1px solid var(--dsw-alias-border-l2, #d7dce5); border-radius: 8px; background: var(--dsw-alias-bg-layer-2, #f7f9fc); color: var(--dsw-alias-label-primary, #1f2430); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.5; white-space: pre; tab-size: 2; }
          .cs-panel-evidence-text.is-wrap { white-space: pre-wrap; overflow-wrap: anywhere; }
          .cs-panel-evidence-text:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #3b6ef5); outline-offset: 1px; }
        `
        function PanelView(props) {
          const { sessionId, useTabInfo } = props
          const tr = typeof props.t === 'function' ? props.t : key => key
          const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null
          const navParams = tabInfo && tabInfo.tab && tabInfo.tab.navigation ? tabInfo.tab.navigation.params : null
          const navCardId = navParams && typeof navParams.cardId === 'string' && navParams.cardId ? navParams.cardId : null
          const navRevision = tabInfo && tabInfo.tab && tabInfo.tab.navigation ? tabInfo.tab.navigation.revision : 0
          const idPrefix = useId()
          const searchId = idPrefix + '-search'
          const kindId = idPrefix + '-kind'
          const taskId = idPrefix + '-task'
          const sourceId = idPrefix + '-source'
          const startId = idPrefix + '-start'
          const linesId = idPrefix + '-lines'
          const [sessionCards, setSessionCards] = useState({ status: 'loading', cards: [], error: null })
          const [selectedId, setSelectedId] = useState(null)
          const [query, setQuery] = useState('')
          const [kind, setKind] = useState('all')
          const [task, setTask] = useState('all')
          const [searchState, setSearchState] = useState({ status: 'idle', cards: [], error: null })
          const [refreshNonce, setRefreshNonce] = useState(0)
          const [searchNonce, setSearchNonce] = useState(0)
          const [evidenceNonce, setEvidenceNonce] = useState(0)
          const [request, setRequest] = useState({ sourceSeq: null, block: 1, startLine: 1, lines: 80 })
          const [draftStart, setDraftStart] = useState('1')
          const [draftLines, setDraftLines] = useState('80')
          const [rangeNotice, setRangeNotice] = useState(null)
          const [evidence, setEvidence] = useState({ status: 'idle', data: null, code: null })
          const [wrap, setWrap] = useState(false)
          const [copyState, setCopyState] = useState('idle')
          const hasFilters = query.trim() !== '' || kind !== 'all' || task !== 'all'
          const refresh = () => {
            setRefreshNonce(value => value + 1)
            setSearchNonce(value => value + 1)
            setEvidenceNonce(value => value + 1)
            setRangeNotice(null)
          }
          function selectCard(id) {
            setSelectedId(id)
            setRequest({ sourceSeq: null, block: 1, startLine: 1, lines: 80 })
            setDraftStart('1')
            setDraftLines('80')
            setRangeNotice(null)
            setCopyState('idle')
            setEvidence({ status: 'idle', data: null, code: null })
          }
          useEffect(() => {
            setSelectedId(null)
            setQuery('')
            setKind('all')
            setTask('all')
            setRequest({ sourceSeq: null, block: 1, startLine: 1, lines: 80 })
            setDraftStart('1')
            setDraftLines('80')
            setRangeNotice(null)
            setCopyState('idle')
            setEvidence({ status: 'idle', data: null, code: null })
            setSessionCards({ status: 'loading', cards: [], error: null })
            setSearchState({ status: 'idle', cards: [], error: null })
          }, [sessionId])
          useEffect(() => {
            if (!sessionId) { setSessionCards({ status: 'error', cards: [], error: 'session' }); return }
            const controller = new AbortController()
            setSessionCards(previous => ({ status: 'loading', cards: previous.cards || [], error: null }))
            ;(async () => {
              try {
                const params = new URLSearchParams({ sessionId })
                const response = await fetch(`${cardsEndpoint}?${params}`, { cache: 'no-store', signal: controller.signal })
                if (!response.ok) throw new Error(`HTTP ${response.status}`)
                const body = await response.json()
                if (!Array.isArray(body?.cards)) throw new Error('Invalid card response')
                if (!controller.signal.aborted) setSessionCards({ status: 'ready', cards: body.cards, error: null })
              } catch (error) {
                if (!controller.signal.aborted) setSessionCards({ status: 'error', cards: [], error: error?.message || 'request failed' })
              }
            })()
            return () => controller.abort()
          }, [sessionId, refreshNonce])
          useEffect(() => {
            if (!sessionId || !hasFilters) { setSearchState({ status: 'idle', cards: [], error: null }); return }
            const controller = new AbortController()
            const timer = setTimeout(async () => {
              setSearchState({ status: 'loading', cards: [], error: null })
              try {
                const params = new URLSearchParams({ sessionId })
                const text = query.trim()
                if (text) params.set('q', text)
                if (kind !== 'all') params.set('kind', kind)
                if (task !== 'all') params.set('task', task)
                const response = await fetch(`${cardsEndpoint}?${params}`, { cache: 'no-store', signal: controller.signal })
                if (!response.ok) throw new Error(`HTTP ${response.status}`)
                const body = await response.json()
                if (!Array.isArray(body?.cards)) throw new Error('Invalid card response')
                if (!controller.signal.aborted) setSearchState({ status: 'ready', cards: body.cards, error: null })
              } catch (error) {
                if (!controller.signal.aborted) setSearchState({ status: 'error', cards: [], error: error?.message || 'request failed' })
              }
            }, query.trim() ? 180 : 0)
            return () => { clearTimeout(timer); controller.abort() }
          }, [sessionId, query, kind, task, hasFilters, searchNonce])
          useEffect(() => {
            if (!navCardId) return
            setQuery('')
            setKind('all')
            setTask('all')
            selectCard(navCardId)
            setSearchNonce(value => value + 1)
          }, [navCardId, navRevision, sessionId])
          useEffect(() => {
            if (sessionCards.status !== 'ready' || selectedId || !sessionCards.cards.length) return
            setSelectedId(sessionCards.cards[0].id)
          }, [sessionCards, selectedId])
          const knownCards = sessionCards.cards
          const selectedCard = selectedId ? knownCards.find(card => card.id === selectedId) || null : null
          const entries = selectedCard && Array.isArray(selectedCard.entries) ? selectedCard.entries : []
          const evidenceSourceSeq = entries.length ? (request.sourceSeq === null ? entries[0].seq : request.sourceSeq) : null
          const evidencePossible = !!(sessionId && selectedCard && selectedCard.kind !== 'parent' && entries.length)
          useEffect(() => {
            if (!evidencePossible) { setEvidence({ status: 'idle', data: null, code: null }); return }
            const controller = new AbortController()
            setEvidence({ status: 'loading', data: null, code: null })
            ;(async () => {
              try {
                const params = new URLSearchParams({
                  sessionId, id: selectedCard.id, block: String(request.block),
                  startLine: String(request.startLine), lines: String(request.lines),
                })
                if (evidenceSourceSeq !== null) params.set('sourceSeq', String(evidenceSourceSeq))
                const response = await fetch(`${evidenceEndpoint}?${params}`, { cache: 'no-store', signal: controller.signal })
                let body = null
                try { body = await response.json() } catch {}
                if (controller.signal.aborted) return
                if (!response.ok) { setEvidence({ status: 'error', data: null, code: body?.error || 'evidence' }); return }
                setEvidence({ status: 'ready', data: body, code: null })
              } catch (error) {
                if (!controller.signal.aborted && error?.name !== 'AbortError') setEvidence({ status: 'error', data: null, code: 'network' })
              }
            })()
            return () => controller.abort()
          }, [sessionId, selectedCard?.id, selectedCard?.kind, evidencePossible, evidenceSourceSeq, request.block, request.startLine, request.lines, evidenceNonce])
          const officialNotice = evidence.status === 'ready' && evidence.data ? evidence.data.officialNotice : null
          useEffect(() => { setCopyState('idle') }, [officialNotice, selectedId])
          const results = hasFilters
            ? (searchState.status === 'ready' ? searchState.cards : [])
            : (sessionCards.cards || [])
          const tasks = []
          for (const card of knownCards) if (typeof card.task === 'string' && card.task && !tasks.includes(card.task)) tasks.push(card.task)
          tasks.sort()
          if (task !== 'all' && !tasks.includes(task)) tasks.push(task)
          const selectedHidden = hasFilters && searchState.status === 'ready' && selectedId && selectedCard && !searchState.cards.some(card => card.id === selectedId)
          const parentCard = selectedCard ? knownCards.find(card => Array.isArray(card.children) && card.children.includes(selectedCard.id)) || null : null
          function rangeText(card) {
            const ranges = Array.isArray(card.ranges) ? card.ranges : []
            return ranges.map(range => `${range.startSeq}–${range.endSeq}`).join(', ')
          }
          function evidenceErrorText(code) {
            if (code === 'card-missing') return tr('panelCardMissing')
            if (code === 'snapshot-missing') return tr('panelSnapshotMissing')
            if (code === 'reference-unavailable') return tr('panelReferenceUnavailable')
            if (code === 'source-missing') return tr('panelSourceMissing')
            if (code === 'no-evidence') return tr('panelNoEvidence')
            if (code === 'range' || code === 'block' || code === 'request') return tr('panelRangeError')
            return tr('panelEvidenceError')
          }
          function applyRange() {
            const start = Number(draftStart)
            const count = Number(draftLines)
            if (!Number.isInteger(start) || start < 1 || !Number.isInteger(count) || count < 1 || count > 200) {
              setRangeNotice(tr('panelLineInputError'))
              return
            }
            if (evidence.status === 'ready' && evidence.data && evidence.data.block === request.block && start > evidence.data.totalLines) {
              setRangeNotice(tr('panelRangeError'))
              return
            }
            setRangeNotice(null)
            setRequest(previous => ({ ...previous, startLine: start, lines: count }))
            setEvidenceNonce(value => value + 1)
          }
          function goRange(start) {
            setDraftStart(String(start))
            setRangeNotice(null)
            setRequest(previous => ({ ...previous, startLine: start }))
            setEvidenceNonce(value => value + 1)
          }
          function changeBlock(next) {
            setDraftStart('1')
            setRangeNotice(null)
            setRequest(previous => ({ ...previous, block: next, startLine: 1 }))
          }
          function chooseSource(seq) {
            setDraftStart('1')
            setRangeNotice(null)
            setRequest(previous => ({ ...previous, sourceSeq: seq, block: 1, startLine: 1 }))
          }
          async function copyOfficialHint(text) {
            try {
              if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') throw new Error('unavailable')
              await navigator.clipboard.writeText(text)
              setCopyState('copied')
            } catch { setCopyState('failed') }
          }
          let detailContent = null
      if (selectedId && !selectedCard) {
        if (sessionCards.status === 'loading') detailContent = h('p', { className: 'cs-panel-status', role: 'status' }, tr('panelLoadingCard'))
        else if (sessionCards.status === 'error') detailContent = null
        else detailContent = h('div', { className: 'cs-panel-alert', role: 'alert' }, h('p', null, tr('panelCardMissing')), h('code', { className: 'cs-panel-id' }, selectedId), h('div', { className: 'cs-panel-inline' }, h('button', { type: 'button', className: 'cs-panel-btn', onClick: refresh }, tr('panelRefresh'))))
          } else if (selectedCard) {
            const evidenceControls = []
            if (selectedCard.kind === 'parent') {
              evidenceControls.push(h('p', { key: 'parent-hint', className: 'cs-panel-status' }, tr('panelParentHint')))
            } else if (!entries.length) {
              evidenceControls.push(h('p', { key: 'no-evidence', className: 'cs-panel-status' }, tr('panelNoEvidence')))
            } else {
              evidenceControls.push(h('div', { key: 'sourcebar', className: 'cs-panel-sourcebar' },
                h('div', { className: 'cs-panel-field' },
                  h('label', { htmlFor: sourceId, className: 'cs-panel-label' }, tr('panelSource')),
                  h('select', { id: sourceId, className: 'cs-panel-input', value: String(evidenceSourceSeq ?? ''), onChange: event => chooseSource(Number(event.target.value)) },
                    ...entries.map(entry => h('option', { key: String(entry.seq) + '-' + entry.type, value: String(entry.seq) }, tr('panelSourceLabel', { seq: entry.seq, type: entry.type })))))))
              if (evidence.status === 'ready' && evidence.data) {
                const data = evidence.data
                evidenceControls.push(h('div', { key: 'blockbar', className: 'cs-panel-blockbar' },
                  h('button', { type: 'button', className: 'cs-panel-btn', disabled: data.block <= 1, onClick: () => changeBlock(Math.max(1, data.block - 1)) }, tr('panelPrevBlock')),
                  h('span', { className: 'cs-panel-rangeinfo' }, tr('panelBlockStatus', { block: data.block, total: data.totalBlocks })),
                  h('button', { type: 'button', className: 'cs-panel-btn', disabled: data.block >= data.totalBlocks, onClick: () => changeBlock(Math.min(data.totalBlocks, data.block + 1)) }, tr('panelNextBlock')),
                  h('button', { type: 'button', className: 'cs-panel-btn', 'aria-pressed': wrap, onClick: () => setWrap(value => !value) }, tr('panelWrap'))))
                evidenceControls.push(h('div', { key: 'origin', className: 'cs-panel-origin' },
                  h('span', { className: `cs-panel-badge ${data.origin === 'display-snapshot' ? 'cs-panel-badge-snapshot' : 'cs-panel-badge-reference'}` }, data.origin === 'display-snapshot' ? tr('originSnapshot') : tr('originSessionReference')),
                  h('span', { className: 'cs-panel-meta' }, tr('panelSourceLabel', { seq: data.sourceSeq, type: data.sourceType }))))
                evidenceControls.push(h('p', { key: 'origin-note', className: 'cs-panel-note' }, data.origin === 'display-snapshot' ? tr('panelSnapshotNote') : tr('panelReferenceNote')))
                if (data.officialNotice) {
                  evidenceControls.push(h('div', { key: 'temporary', className: 'cs-panel-callout', role: 'note' },
                    h('p', null, h('strong', null, tr('panelTemporaryTitle'))),
                    h('p', null, tr('panelTemporaryNote')),
                    h('code', null, data.officialNotice),
                    h('p', null, tr('panelTemporaryMissingNote')),
                    h('div', { className: 'cs-panel-inline' },
                      h('button', { type: 'button', className: 'cs-panel-btn', onClick: () => void copyOfficialHint(data.officialNotice) }, copyState === 'copied' ? tr('panelCopiedHint') : tr('panelCopyHint')),
                      copyState === 'failed' ? h('span', { role: 'status', className: 'cs-panel-note' }, tr('panelCopyFailed')) : null)))
                }
                evidenceControls.push(h('form', { key: 'rangeform', className: 'cs-panel-rangeform', onSubmit: event => { event.preventDefault(); applyRange() } },
                  h('div', { className: 'cs-panel-field' },
                    h('label', { htmlFor: startId, className: 'cs-panel-label' }, tr('panelStartLine')),
                    h('input', { id: startId, className: 'cs-panel-input', type: 'number', min: 1, step: 1, value: draftStart, onChange: event => setDraftStart(event.target.value) })),
                  h('div', { className: 'cs-panel-field' },
                    h('label', { htmlFor: linesId, className: 'cs-panel-label' }, tr('panelLineCount')),
                    h('input', { id: linesId, className: 'cs-panel-input', type: 'number', min: 1, max: 200, step: 1, value: draftLines, onChange: event => setDraftLines(event.target.value) })),
                  h('button', { type: 'submit', className: 'cs-panel-btn is-active' }, tr('panelLoadRange'))))
                evidenceControls.push(h('div', { key: 'rangebtns', className: 'cs-panel-rangebtns' },
                  h('button', { type: 'button', className: 'cs-panel-btn', disabled: data.startLine <= 1, onClick: () => goRange(Math.max(1, data.startLine - request.lines)) }, tr('panelPrevRange')),
                  h('button', { type: 'button', className: 'cs-panel-btn', disabled: data.endLine >= data.totalLines, onClick: () => goRange(data.endLine + 1) }, tr('panelNextRange'))))
                evidenceControls.push(h('p', { key: 'rangeinfo', className: 'cs-panel-rangeinfo', role: 'status' }, tr('panelRangeStatus', { start: data.startLine, end: data.endLine, total: data.totalLines })))
                if (rangeNotice) evidenceControls.push(h('p', { key: 'range-alert', className: 'cs-panel-alert', role: 'alert' }, rangeNotice))
                evidenceControls.push(h('pre', { key: 'text', className: `cs-panel-evidence-text${wrap ? ' is-wrap' : ''}`, tabIndex: 0, 'aria-label': tr('panelEvidence') + ' ' + data.sourceSeq + ' ' + data.block }, data.text))
              } else if (evidence.status === 'error') {
                evidenceControls.push(h('div', { key: 'evidence-error', className: 'cs-panel-alert', role: 'alert' },
                  h('p', null, evidenceErrorText(evidence.code)),
                  h('button', { type: 'button', className: 'cs-panel-btn', onClick: () => setEvidenceNonce(value => value + 1) }, tr('panelRetry'))))
              } else {
                evidenceControls.push(h('p', { key: 'evidence-loading', className: 'cs-panel-status', role: 'status' }, tr('panelEvidenceLoading')))
              }
              if (rangeNotice && evidence.status !== 'ready') evidenceControls.push(h('p', { key: 'range-alert-2', className: 'cs-panel-alert', role: 'alert' }, rangeNotice))
            }
            detailContent = h(Fragment, null,
              h('div', { className: 'cs-panel-cardhead' },
                h('span', { className: `cs-panel-kind cs-panel-kind-${selectedCard.kind}` }, tr(`kind.${selectedCard.kind}`)),
                h('span', { className: 'cs-panel-cardtitle' }, selectedCard.title || tr('titleFallback'))),
              h('code', { className: 'cs-panel-id' }, selectedCard.id),
              selectedCard.task ? h('div', { className: 'cs-panel-meta' }, tr('panelTask') + ': ' + selectedCard.task) : null,
              rangeText(selectedCard) ? h('div', { className: 'cs-panel-meta' }, tr('panelRange') + ': ' + rangeText(selectedCard)) : null,
              parentCard ? h('div', { className: 'cs-panel-inline', style: { marginTop: '6px' } }, h('button', { type: 'button', className: 'cs-panel-btn', onClick: () => selectCard(parentCard.id) }, tr('panelOpenParent'))) : null,
              h('div', { className: 'cs-panel-section' },
                h('h3', { className: 'cs-panel-section-title' }, tr('panelDecision')),
                h('p', { className: 'cs-panel-text' }, selectedCard.conclusion || tr('noConclusion')),
                selectedCard.carry && selectedCard.carry.length ? h('ul', { className: 'cs-panel-list-facts' }, ...selectedCard.carry.map((fact, index) => h('li', { key: index }, fact))) : null),
              selectedCard.children && selectedCard.children.length ? h('div', { className: 'cs-panel-section' },
                h('h3', { className: 'cs-panel-section-title' }, tr('panelChildren')),
                h('div', { className: 'cs-panel-chips' }, ...selectedCard.children.map(childId => {
                  const child = knownCards.find(card => card.id === childId)
              return h('button', { key: childId, type: 'button', className: 'cs-panel-btn', title: childId, onClick: () => selectCard(childId) }, child ? (child.title || tr('titleFallback')) + ' · ' + childId.slice(0, 11) : childId)
                }))) : null,
              h('div', { className: 'cs-panel-section' },
                h('h3', { className: 'cs-panel-section-title' }, tr('panelEvidence')),
                ...evidenceControls))
          } else if (!selectedId) {
            detailContent = h('p', { className: 'cs-panel-status' }, sessionCards.status === 'loading' ? tr('panelLoadingCard') : '')
          }
          return h('div', { className: 'dsh-cs-panel', 'data-context-staging-panel': '' },
            h('style', null, panelStyles),
            h('section', { className: 'cs-panel-box cs-panel-search', 'aria-label': tr('panelTitle') },
              h('div', { className: 'cs-panel-head' },
                h('div', null,
                  h('h2', { className: 'cs-panel-title' }, tr('panelTitle')),
                  h('p', { className: 'cs-panel-desc' }, tr('panelDescription'))),
                h('button', { type: 'button', className: 'cs-panel-btn', onClick: refresh }, tr('panelRefresh'))),
              h('div', { className: 'cs-panel-field cs-panel-field-wide' },
                h('label', { htmlFor: searchId, className: 'cs-panel-label' }, tr('panelSearchLabel')),
                h('input', { id: searchId, type: 'search', className: 'cs-panel-input', value: query, placeholder: tr('panelSearchPlaceholder'), autoComplete: 'off', onChange: event => setQuery(event.target.value) })),
              h('div', { className: 'cs-panel-filters' },
                h('div', { className: 'cs-panel-field' },
                  h('label', { htmlFor: kindId, className: 'cs-panel-label' }, tr('panelKindFilter')),
                  h('select', { id: kindId, className: 'cs-panel-input', value: kind, onChange: event => setKind(event.target.value) },
                    h('option', { value: 'all' }, tr('panelAll')),
                    ...['output', 'phase', 'parent'].map(item => h('option', { key: item, value: item }, tr(`kind.${item}`))))),
                h('div', { className: 'cs-panel-field' },
                  h('label', { htmlFor: taskId, className: 'cs-panel-label' }, tr('panelTaskFilter')),
                  h('select', { id: taskId, className: 'cs-panel-input', value: task, onChange: event => setTask(event.target.value) },
                    h('option', { value: 'all' }, tr('panelAll')),
                    ...tasks.map(item => h('option', { key: item, value: item }, item))))),
              h('p', { className: 'cs-panel-hint' }, tr('panelReadOnlyHint'))),
            h('section', { className: 'cs-panel-box cs-panel-listbox', 'aria-label': tr('panelCardsList') },
              h('div', { className: 'cs-panel-listhead' },
                h('span', { className: 'cs-panel-count' }, tr('panelResultCount', { count: results.length, total: knownCards.length })),
                hasFilters && searchState.status === 'loading' ? h('span', { className: 'cs-panel-status', role: 'status' }, tr('panelSearchLoading')) : null),
              sessionCards.status === 'error'
                ? h('div', { className: 'cs-panel-alert', role: 'alert' }, h('p', null, tr('panelLoadError')), h('button', { type: 'button', className: 'cs-panel-btn', onClick: refresh }, tr('panelRetry')))
                : hasFilters && searchState.status === 'error'
                  ? h('div', { className: 'cs-panel-alert', role: 'alert' }, h('p', null, tr('panelLoadError')), h('button', { type: 'button', className: 'cs-panel-btn', onClick: () => setSearchNonce(value => value + 1) }, tr('panelRetry')))
                  : hasFilters && (searchState.status === 'loading' || searchState.status === 'idle')
                    ? h('p', { className: 'cs-panel-status', role: 'status' }, tr('panelSearchLoading'))
                    : !hasFilters && sessionCards.status === 'loading' && !knownCards.length
                      ? h('p', { className: 'cs-panel-status', role: 'status' }, tr('panelSearchLoading'))
                      : results.length === 0
                        ? h('p', { className: 'cs-panel-status' }, hasFilters ? tr('panelNoMatches') : tr('panelEmpty'))
                        : h('ul', { className: 'cs-panel-list' }, ...results.map(card => h('li', { key: card.id },
                            h('button', { type: 'button', className: `cs-panel-listitem${card.id === selectedId ? ' is-selected' : ''}`, 'aria-pressed': card.id === selectedId, onClick: () => selectCard(card.id) },
                              h('span', { className: 'cs-panel-list-row' },
                                h('span', { className: `cs-panel-kind cs-panel-kind-${card.kind}` }, tr(`kind.${card.kind}`)),
                                h('span', { className: 'cs-panel-listtitle' }, card.title || tr('titleFallback'))),
                              h('code', { className: 'cs-panel-listid' }, card.id),
                              h('span', { className: 'cs-panel-snippet' }, shortConclusion(card.conclusion) || tr('noConclusion')),
                              h('span', { className: 'cs-panel-meta' }, rangeText(card) ? tr('panelRange') + ': ' + rangeText(card) : ''))))),
            selectedHidden ? h('p', { className: 'cs-panel-status', role: 'status' }, tr('panelSelectedHidden')) : null,
            h('section', { className: 'cs-panel-box cs-panel-detail', 'aria-label': tr('panelCardDetails') }, detailContent)))
        }

    function StorageRow({ t }) {
      const [report, setReport] = useState(null)
      const [pending, setPending] = useState('loading')
      const [selected, setSelected] = useState(null)
      const [status, setStatus] = useState(null)
      const controller = useRef(null)
      const focusTarget = useRef(null)
      const refreshButton = useRef(null)
      const warningId = useId()
      const focusOnMount = target => node => {
        if (node && focusTarget.current === target) {
          node.focus()
          focusTarget.current = null
        }
      }
      const request = useCallback(async sessionId => {
        const deleting = sessionId !== undefined
        controller.current?.abort()
        const operation = new AbortController()
        controller.current = operation
        setPending(deleting ? 'deleting' : 'loading')
        setStatus(null)
        try {
          const response = await fetch(deleting ? `${endpoint}?${new URLSearchParams({ sessionId })}` : endpoint, {
            ...(deleting ? { method: 'DELETE', headers: { 'X-Context-Staging-Confirm': 'delete-session' } } : {}),
            signal: operation.signal,
          })
          if (!response.ok) throw new Error('Storage request failed')
          const result = await response.json()
          if (operation.signal.aborted) return
          setReport(result)
          if (deleting) {
            focusTarget.current = 'refresh'
            setSelected(null)
            setStatus('deleted')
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
        const actions = selected === row.sessionId ? h('div', null,
          h('p', { id: warningId }, t('warning')),
          h('div', { className: 'storage-confirm' },
            h('button', { type: 'button', disabled: !!pending, ref: focusOnMount('cancel'), onClick: () => {
              focusTarget.current = row.sessionId
              setSelected(null)
            } }, t('cancel')),
            h('button', { type: 'button', disabled: !!pending, 'aria-describedby': warningId,
              onClick: () => void request(row.sessionId) }, t('confirm')))) :
          h('button', {
            type: 'button', disabled: !!pending, 'aria-label': `${t('remove')} ${row.sessionId}`, ref: focusOnMount(row.sessionId),
            onClick: () => {
              focusTarget.current = 'cancel'
              setSelected(row.sessionId)
            },
          }, t('remove'))
        return h('tr', { key: row.sessionId },
          h('th', { scope: 'row' }, row.sessionId),
          h('td', null, format.format(total), h('dl', null, ...breakdown)),
          h('td', null, actions))
      })

      return h('section', { className: 'context-staging-storage', 'aria-label': t('title') },
        h('style', null, styles),
        h('div', { className: 'storage-heading' },
          h('h3', null, t('title')),
          h('button', { type: 'button', disabled: !!pending, ref: refreshButton, onClick: () => void request() }, t('refresh'))),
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
        ctx.effect(() => ctx.locale.register(cardsLocale, cardDictionaries))
        ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: 'context-staging-storage', order: 95, locale }, StorageRow))
        ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: cardNodeKind, locale: cardsLocale }, CardView))
        ctx.inject(['uiConversation'], scope => {
          scope.effect(() => scope.uiConversation.events.register(cardNodeDefinition))
        })
        const tPanel = ctx.locale.bind(cardsLocale)
        ctx.inject(['sidebarRightTabs'], scope => {
          try {
            scope.effect(() => scope.sidebarRightTabs.register({
              id: panelTypeId, kind: panelKind,
              title: () => tPanel('panelTitle'),
              guide: [{ id: 'open', order: 55, title: () => tPanel('panelTitle'), description: () => tPanel('panelDescription') }],
            }))
            scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
              name: 'sidebar.right.pane.tab', key: panelTypeId, locale: cardsLocale,
            }, PanelView))
          } catch (error) {
            ctx.logger?.warn('Context staging sidebar panel is unavailable', error)
          }
        })
        ctx.inject(['sidebarRight'], scope => {
          const opener = cardId => {
            scope.sidebarRight.openTab(panelKind, { params: { cardId } })
          }
          panelOpener = opener
          scope.effect(() => () => { if (panelOpener === opener) panelOpener = null })
        })
      },
    }
  },
})
