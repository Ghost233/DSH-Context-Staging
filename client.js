window.__ModuleLoader__.load({
  id: 'dsh-context-staging',
  factory(require) {
    const { Fragment, createElement: h, useCallback, useEffect, useId, useRef, useState } = require('react')
    const slot = 'settings.general.group.data.item'
    const locale = 'context-staging.storage'
    const endpoint = '/api/context-staging/storage'
    const quotaEndpoint = '/api/context-staging/storage/quota'
    const settingsEndpoint = '/api/context-staging/settings'
    const settingsGroups = {
      compressionSettings: ['enabled', 'autoStage', 'batchRatio', 'batchMinTokens', 'batchMaxTokens', 'nativePressureRatio'],
      recallSettings: ['autoRecall', 'recallSilent', 'searchPageSize', 'searchTokenBudget', 'recallTimeoutMs', 'recallMaxResults',
        'recallTokenBudget', 'recallMinScore', 'recallCooldownMs', 'recallFailureThreshold'],
      embeddingSettings: ['embeddingBaseUrl', 'embeddingModel', 'embeddingTimeoutMs', 'backfillBatchSize', 'backfillConcurrency'],
    }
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
        runtimeSettings: 'Compression, search and recall settings',
        settingsScope: 'Settings scope',
        globalSettings: 'Global defaults',
        compressionSettings: 'Compression',
        recallSettings: 'Search and recall',
        embeddingSettings: 'Local embeddings',
        saveRuntimeSettings: 'Save preferences',
        runtimeSaved: 'Preferences saved.',
        runtimeReadOnly: 'This profile provides read-only settings.',
        toolSetFull: 'Model tools: Full profile set', toolSetMinimal: 'Model tools: Minimal profile set',
        toolSetUnavailable: 'Model tool set unavailable',
        runtimeLoadError: 'Could not load preferences.',
        runtimeInvalid: 'Check the values, including ranges and the local embedding address.',
        runtimeRejected: 'Could not save preferences in this profile.',
        useWorkspaceValue: 'Override global value',
        disabled: 'Disabled',
        enabledLabel: 'Enable compression',
        autoStage: 'Stage automatically',
        batchRatio: 'Batch threshold (window fraction)',
        batchMinTokens: 'Minimum batch threshold (tokens)',
        batchMaxTokens: 'Maximum batch threshold (tokens)',
        nativePressureRatio: 'Early check (native threshold fraction)',
        autoRecall: 'Enable automatic recall',
        recallSilent: 'Hide automatic recall hints',
        searchPageSize: 'Search results per page',
        searchTokenBudget: 'Search token budget',
        recallTimeoutMs: 'Recall time budget (ms)',
        recallMaxResults: 'Maximum recall results',
        recallTokenBudget: 'Recall token budget',
        recallMinScore: 'Minimum recall relevance (0–1)',
        recallCooldownMs: 'Provider cooldown (ms)',
        recallFailureThreshold: 'Failures before cooldown',
        embeddingBaseUrl: 'Loopback service URL',
        embeddingModel: 'Embedding model',
        embeddingTimeoutMs: 'Embedding timeout (ms)',
        backfillBatchSize: 'Embedding backfill batch size',
        backfillConcurrency: 'Concurrent embedding requests',
        checkOrphans: 'Check for orphaned data',
        checkingOrphans: 'Checking stored sessions…',
        noOrphans: 'No orphaned data confirmed.',
        orphansFound: 'Orphaned plugin data found',
        orphanUnknown: 'Sessions that could not be verified',
        orphanCheckError: 'Could not check orphaned data.',
        removeOrphan: 'Delete orphaned plugin data',
        orphanWarning: 'DSH reports no stored session for this ID. Confirm permanent deletion of its plugin cards and snapshots.',
        orphanChanged: 'The session could not be confirmed absent. Check again before deleting.',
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
        runtimeSettings: '压缩、搜索与召回设置',
        settingsScope: '设置范围',
        globalSettings: '全局默认值',
        compressionSettings: '压缩',
        recallSettings: '搜索与召回',
        embeddingSettings: '本地嵌入',
        saveRuntimeSettings: '保存偏好',
        runtimeSaved: '已保存偏好。',
        runtimeReadOnly: '此配置仅支持读取设置。',
        toolSetFull: '模型工具：完整档', toolSetMinimal: '模型工具：精简档',
        toolSetUnavailable: '模型工具档位不可用',
        runtimeLoadError: '无法读取偏好。',
        runtimeInvalid: '请检查设置值、参数范围与本地嵌入地址。',
        runtimeRejected: '无法保存到此配置。',
        useWorkspaceValue: '覆盖全局值',
        disabled: '停用',
        enabledLabel: '启用压缩',
        autoStage: '自动暂存',
        batchRatio: '批量门槛（占窗口比例）',
        batchMinTokens: '最低批量门槛（Token）',
        batchMaxTokens: '最高批量门槛（Token）',
        nativePressureRatio: '提前检查（占原生阈值比例）',
        autoRecall: '启用自动召回',
        recallSilent: '隐藏自动召回提示',
        searchPageSize: '每页搜索结果数',
        searchTokenBudget: '搜索 Token 预算',
        recallTimeoutMs: '召回时限（毫秒）',
        recallMaxResults: '最多召回条数',
        recallTokenBudget: '召回 Token 预算',
        recallMinScore: '最低召回相关度（0–1）',
        recallCooldownMs: '来源冷却时间（毫秒）',
        recallFailureThreshold: '触发冷却的连续失败次数',
        embeddingBaseUrl: '回环服务地址',
        embeddingModel: '嵌入模型',
        embeddingTimeoutMs: '嵌入超时（毫秒）',
        backfillBatchSize: '向量补齐批量',
        backfillConcurrency: '嵌入请求并发数',
        checkOrphans: '核对孤立资料',
        checkingOrphans: '正在核对持久会话…',
        noOrphans: '未确认有孤立资料。',
        orphansFound: '发现孤立插件资料',
        orphanUnknown: '无法核实的会话',
        orphanCheckError: '无法核对孤立资料。',
        removeOrphan: '删除孤立插件资料',
        orphanWarning: 'DSH 查不到该 ID 对应的持久会话。确认后会永久删除其插件卡片和快照。',
        orphanChanged: '无法确认会话缺失，请重新核对。',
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
      .context-staging-storage .settings-grid { grid-template-columns: repeat(auto-fit, minmax(min(100%, 215px), 1fr)); }
      .context-staging-storage .settings-grid input[type=checkbox] { width: auto; margin-inline-end: 6px; }
      .context-staging-storage .settings-grid select { width: 100%; }
      .context-staging-storage fieldset { border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; min-width: 0; margin: 10px 0; }
      .context-staging-storage .settings-scope { display: flex; flex-wrap: wrap; gap: 6px; margin-block: 8px; }
      .context-staging-storage .settings-scope select { max-width: 100%; }
      .context-staging-storage .quota-stages { list-style: none; padding: 0; margin: 6px 0; display: grid; gap: 6px; }
      .context-staging-storage .quota-stages li { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
      .context-staging-storage .quota-stages label { display: flex; align-items: center; gap: 4px; flex: 1 1 220px; }
      .context-staging-storage .quota-notices { margin: 6px 0; padding-inline-start: 18px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
    `

    const cardsLocale = 'context-staging.cards'
    const cardsEndpoint = '/api/context-staging/cards'
    const statsEndpoint = '/api/context-staging/stats'
    const cardNodeKind = 'context-staging-card'
    const cardDictionaries = {
      en: {
        'kind.output': 'Tool output', 'kind.phase': 'PTC phase', 'kind.parent': 'Merged card', titleFallback: 'Context summary',
        minimal: 'Minimal', standard: 'Full', jump: 'Jump to full card',
        foldedBar: 'Archived process', jumpMissing: 'The full card is outside the loaded history.',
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
        panelConclusionNote: 'The conclusion comes from the model. Evidence verification checks the source and content of the excerpt. Use the evidence to assess the conclusion.',
        statsCurrent: 'Last input {last} · pending savings estimate {pending} tokens',
        statsTitle: 'Observed session input', statsUnavailable: 'Unavailable', statsEmpty: 'No live requests or staging activity observed yet.',
        statsLoading: 'Loading session statistics…', statsError: 'Could not load session statistics.',
        statsScope: 'Live conversation requests in this open session, including failed attempts. Reopening the session starts a new observation window.',
        statsRequests: '{requests} observed requests · {attempts} attempts without an assistant message',
        statsTokens: 'Input tokens', statsAverage: 'Average', statsPeak: 'Peak', statsSamples: 'Samples',
        statsInput: 'Total input', statsUncached: 'Uncached input', statsCached: 'Cached input',
        statsCacheRead: 'Cache reads', statsCacheWrite: 'Cache writes',
        statsEffects: 'Estimated changes to context', statsCompression: 'Card compression',
        statsManagement: 'Receipt cleanup', statsReadback: 'Evidence readbacks folded', statsRecall: 'Recall clues added',
        statsReadbackAdded: 'Read results added', statsEffectsNote: 'Read additions cover direct read results and verified standalone nested read results.',
        statsChanges: '{count} changes', statsRemoved: '{tokens} tokens reduced', statsAdded: '{tokens} tokens added',
        statsMeasured: '{measured}/{count} estimated',
        statsTrend: 'Recent requests · total input tokens', statsTrendPoint: 'Request {request} · {tokens}',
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
        panelUnverifiedNotice: 'Unverified source: the displayed evidence contains text resembling a temporary full-text notice. Verify its origin in the original DSH record before using it.',
        panelWrap: 'Wrap long lines', panelReadOnlyHint: 'Sidebar browsing does not add content to the model request or change chat scroll position.',
        drillChildren: 'Show subcards ({count})', collapseChildren: 'Hide subcards',
        expandDetails: 'Show details', collapseDetails: 'Hide details',
        backParent: 'Back to parent card',
        nativeHistory: 'Original rows follow DSH’s display settings. Read archived evidence in the sidebar.',
        recallSummary: 'Context Staging recall · {count} clues · {tokens} Token',
      },
      zh: {
        'kind.output': '工具输出', 'kind.phase': 'PTC 阶段', 'kind.parent': '合并卡片', titleFallback: '上下文摘要',
        minimal: '极简', standard: '完整', jump: '跳到完整卡片',
        foldedBar: '已归档过程', jumpMissing: '完整卡片尚未加载在当前历史中。',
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
        panelConclusionNote: '结论来自模型答复。证据校验覆盖摘录的来源和内容，结论是否准确需结合证据判断。',
        statsCurrent: '最近一次输入 {last} · 待压缩预计可省 {pending} Token',
        statsTitle: '当前会话输入统计', statsUnavailable: '不可用', statsEmpty: '暂未观察到模型请求或插件操作。',
        statsLoading: '正在读取会话统计…', statsError: '暂时无法加载会话统计。',
        statsScope: '统计本次打开会话期间观察到的对话请求，含失败尝试。重新打开会话后重新观察。',
        statsRequests: '观察到 {requests} 次请求 · {attempts} 次未形成助手消息',
        statsTokens: '输入 token', statsAverage: '平均', statsPeak: '峰值', statsSamples: '样本',
        statsInput: '总输入', statsUncached: '未缓存输入', statsCached: '缓存输入',
        statsCacheRead: '缓存读取', statsCacheWrite: '缓存写入',
        statsEffects: '上下文变化估算', statsCompression: '卡片压缩',
        statsManagement: '管理回执收起', statsReadback: '证据回读收起', statsRecall: '自动召回线索注入',
        statsReadbackAdded: '回读结果新增', statsEffectsNote: '回读新增量涵盖原生回读工具结果及已核验的独立嵌套回读结果。',
        statsChanges: '{count} 次', statsRemoved: '减少 {tokens} token', statsAdded: '新增 {tokens} token',
        statsMeasured: '{measured}/{count} 次有估算值',
        statsTrend: '近期请求 · 总输入 token', statsTrendPoint: '第 {request} 次请求 · {tokens}',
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
        panelUnverifiedNotice: '来源未核实：展示证据中含有类似临时全文提示的文字。使用前请在 DSH 原始记录中核实来源。',
        panelWrap: '自动换行', panelReadOnlyHint: '侧栏浏览不会向模型请求追加内容，也不会改动聊天阅读位置。',
        drillChildren: '展开子项（{count}）', collapseChildren: '收起子项',
        expandDetails: '展开详情', collapseDetails: '收起详情',
        backParent: '返回父卡片',
        nativeHistory: '原始记录按 DSH 的显示设置呈现，可在侧栏回读归档证据。',
        recallSummary: '上下文暂存召回 · {count} 条线索 · {tokens} Token',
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
    function isConfirmedCard(card) {
      return Boolean(card) && (card.status == null || card.status === 'committed')
    }
    function cardPresentation(state, id, replacement) {
      const card = state?.cards.get(id)
      return {
        status: state?.status ?? 'idle', card,
        parent: state?.visibleParent.get(id), hidden: state?.hidden.has(id) ?? false,
        drilled: state?.drilled.has(id) ?? false, details: state?.details.has(id) ?? false,
        minimal: state?.visibleParent.has(id) ? false : state?.minimal ?? false,
        showUnavailable: !state?.lastFull || state.lastFull === replacement ||
          (state.status === 'ready' && state.cards.size > 0),
      }
    }
    function notifyCards(state, id) {
      const subscriptions = id === undefined ? state.members.values() : [state.members.get(id) || []]
      for (const members of subscriptions) for (const member of members) {
        const view = cardPresentation(state, member.id, member.replacement)
        if (Object.keys(view).some(key => view[key] !== member.view[key])) {
          member.view = view
          member.notify()
        }
      }
    }
    function updateCardTree(state) {
      const parents = new Map()
      const shown = []
      const visibleParent = new Map()
      const hidden = new Set()
      for (const [id, card] of state.cards) {
        if (!state.fulls.has(id) || !isConfirmedCard(card)) continue
        for (const childId of card.children || []) {
          const child = state.cards.get(childId)
          if (childId !== id && (!child || isConfirmedCard(child))) {
            if (!parents.has(childId)) parents.set(childId, [])
            parents.get(childId).push(id)
          }
        }
      }
      for (const id of state.cards.keys()) {
        if (!parents.has(id)) shown.push(id)
      }
      const reachable = new Set(shown)
      for (let index = 0; index < shown.length; index++) {
        const id = shown[index]
        if (!state.fulls.has(id) || !state.drilled.has(id)) continue
        for (const child of state.cards.get(id)?.children || []) {
          if (!parents.has(child) || reachable.has(child)) continue
          reachable.add(child)
          shown.push(child)
        }
      }
      for (const [id, candidates] of parents) {
        const parent = candidates.find(candidate => reachable.has(candidate) && state.drilled.has(candidate))
        if (parent) visibleParent.set(id, parent)
        else {
          hidden.add(id)
          state.drilled.delete(id)
          state.details.delete(id)
        }
      }
      state.visibleParent = visibleParent
      state.hidden = hidden
      notifyCards(state)
    }
    function scheduleCardUpdate(sessionId, state) {
      if (state.scheduled) return
      state.scheduled = true
      void Promise.resolve().then(() => {
        state.scheduled = false
        if (cardSessions.get(sessionId) !== state) return
        state.lastFull = 0
        for (const members of state.members.values()) for (const member of members) {
          if (member.full) state.lastFull = Math.max(state.lastFull, member.replacement)
        }
        updateCardTree(state)
        const missing = state.status === 'ready' && [...state.members.keys()].some(id => !state.cards.has(id) && !state.requested.has(id))
        if (state.status === 'idle' || missing) void refreshCards(sessionId, state)
      })
    }
    function subscribeCard(sessionId, id, full, replacement, view, notify) {
      if (!sessionId || !id) return
      let state = cardSessions.get(sessionId)
      if (!state) {
        state = {
          status: 'idle', cards: new Map(), requested: new Set(), members: new Map(), fulls: new Map(),
          visibleParent: new Map(), hidden: new Set(), drilled: new Set(), details: new Set(), minimal: false,
        }
        cardSessions.set(sessionId, state)
      }
      const member = { id, full, replacement, notify, view }
      let members = state.members.get(id)
      if (!members) state.members.set(id, members = new Set())
      members.add(member)
      if (full) state.fulls.set(id, (state.fulls.get(id) || 0) + 1)
      scheduleCardUpdate(sessionId, state)
      return () => {
        members.delete(member)
        if (!members.size) {
          state.members.delete(id)
          state.requested.delete(id)
          state.details.delete(id)
          state.drilled.delete(id)
        }
        if (full) {
          const count = state.fulls.get(id) - 1
          if (count) state.fulls.set(id, count)
          else state.fulls.delete(id)
        }
        if (state.members.size) scheduleCardUpdate(sessionId, state)
        else {
          state.controller?.abort()
          cardSessions.delete(sessionId)
        }
      }
    }
    async function refreshCards(sessionId, state) {
      if (!state || state.controller) return
      const controller = new AbortController()
      state.controller = controller
      for (const id of state.members.keys()) state.requested.add(id)
      state.status = 'loading'
      notifyCards(state)
      try {
        const response = await fetch(`${cardsEndpoint}?${new URLSearchParams({ sessionId })}`, { cache: 'no-store', signal: controller.signal })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const body = await response.json()
        if (!Array.isArray(body?.cards)) throw new Error('Invalid card response')
        if (controller.signal.aborted) return
        state.cards = new Map(body.cards.map(card => [card.id, card]))
        state.status = 'ready'
      } catch {
        if (controller.signal.aborted) return
        state.status = 'error'
      } finally {
        state.controller = null
      }
      updateCardTree(state)
      scheduleCardUpdate(sessionId, state)
    }
    function toggleDetails(state, id) {
      if (state.details.has(id)) state.details.delete(id)
      else state.details.add(id)
      notifyCards(state, id)
    }
    function extractCardId(text) {
      const match = /^(?:Context staging card |(?:PTC|Tool) evidence archived with )(cs-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(String(text || ''))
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
      const preview = event.type === 'tool/result' && /\[\.\.\. omitted; context_staging_read (cs-[a-f0-9-]{36}) (\d+)\/(\d+)\]$/.exec(text)
      const cardId = preview ? preview[1] : extractCardId(text)
      if (!cardId) return null
      const full = preview ? preview[2] === preview[3] : text.startsWith(`Context staging card ${cardId}`)
      const parent = !preview && full && text.includes('\nChild cards: ')
      return {
        cardId, full, parent, replacement: event.seq,
        targetSeq: Number.isSafeInteger(op.startSeq) ? op.startSeq : event.seq,
        messageType: event.type,
      }
    }
    function parseRecall(event) {
      if (event?.type !== 'user/message' || event.surfaceOp !== 'append') return null
      const { id, source, content } = event.data || {}
      if (source?.kind !== 'context-staging' || typeof id !== 'string' || !id.startsWith('cs-recall-')) return null
      const recall = source.recall
      if (recall?.collapsed !== true || typeof recall.silent !== 'boolean' ||
          !Number.isSafeInteger(recall.count) || recall.count < 1 ||
          !Number.isSafeInteger(recall.usedTokens) || recall.usedTokens < 0 ||
          !Array.isArray(content) || content.length !== 1 ||
          content[0]?.type !== 'text' || typeof content[0].text !== 'string') return null
      return { recall, text: content[0].text, anchorSeq: event.seq }
    }
    const cardNodeDefinition = {
      kind: 'context-staging-card-copy',
      target: 'chat',
      match(event) {
        const parsed = parseReplacement(event) || parseRecall(event)
        return parsed ? { id: String(event.seq), role: 'start', exclusive: true } : null
      },
      start(_context, match) { return parseReplacement(match.event) || parseRecall(match.event) },
      update(context) { return context.state },
      buildViewNode(context) {
        const data = context.state
        if (!data) return null
        if (data.recall) {
          if (data.recall.silent) return null
          return {
            key: context.key, id: context.id, kind: 'context-staging-recall', target: 'chat',
            anchorSeq: data.anchorSeq, location: context.start?.location || { kind: 'session' }, visibility: 'visible', data,
            groupTree: 'turn',
          }
        }
        return {
          key: context.key, id: context.id, kind: cardNodeKind, target: 'chat',
          anchorSeq: data.parent ? data.replacement : data.targetSeq,
          location: { kind: 'session' }, visibility: 'visible', data,
        }
      },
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
    function RecallView({ node, t }) {
      const { recall, text } = node.data
      return h('details', { className: 'dsh-cs-wrap', 'data-context-staging-recall': true },
        h('summary', null, t('recallSummary', { count: recall.count, tokens: recall.usedTokens })),
        h('p', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, text))
    }
    function CardView(props) {
      const { node, sessionId: sid, t } = props
      const { cardId, full, replacement, parent: parentNode } = node.data
      const [, setRevision] = useState(0)
      const [notice, setNotice] = useState(null)
      const state = cardSessions.get(sid)
      const view = cardPresentation(state, cardId, replacement)
      useEffect(() => subscribeCard(sid, cardId, full, replacement, view, () => setRevision(value => value + 1)), [sid, cardId, full, replacement])
      const { status, card, parent, hidden, drilled, details, minimal, showUnavailable } = view
      if (!cardId || hidden) return null
      if (status === 'error') {
        if (!full || !showUnavailable) return null
        return h('div', { className: 'dsh-cs-wrap', 'data-context-staging-node': 'error' },
          h('style', null, cardStyles),
          h('section', { className: 'dsh-cs-card dsh-cs-error', role: 'status' },
            h('div', { className: 'dsh-cs-error-text' }, t('loadError')),
            h('button', { type: 'button', className: 'dsh-cs-btn', onClick: () => void refreshCards(sid, state) }, t('retry'))))
      }
      if (status !== 'ready') return null
      if (!card) {
        if (!full || !showUnavailable) return null
        return h('div', { className: 'dsh-cs-wrap', 'data-context-staging-node': 'missing' },
          h('style', null, cardStyles),
          h('section', { className: 'dsh-cs-card dsh-cs-error', role: 'status', 'data-context-staging-card': cardId },
            h('div', { className: 'dsh-cs-error-text' }, t('missingCard'))))
      }
      const isChild = Boolean(parent)
      if (!full && (card.kind === 'parent' || parentNode)) return null
      const canDrill = full && isConfirmedCard(card) && card.children?.length > 0
      function openPanel() {
        setNotice(openSidebarPanel(cardId) ? null : t('panelUnavailable'))
      }
      function jumpTo(id) {
        const target = document.getElementById(cardDomId(sid, id))
        if (!target) { setNotice(t('jumpMissing')); return }
        target.focus({ preventScroll: true })
        target.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
        setNotice(null)
      }
      function toggleDrillView() {
        if (drilled) state.drilled.delete(cardId)
        else state.drilled.add(cardId)
        updateCardTree(state)
        if (!drilled) requestAnimationFrame(() => requestAnimationFrame(() => {
          if (cardSessions.get(sid) !== state || !state.drilled.has(cardId)) return
          for (const id of card.children) {
            const element = document.getElementById(cardDomId(sid, id))
            if (!element) continue
            element.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
            break
          }
        }))
      }
      const title = card.title || t('titleFallback')
      const conclusion = shortConclusion(card.conclusion) || t('noConclusion')
      const benefitText = card.benefit
        ? t('benefit', { before: formatNumber(card.benefit.before), after: formatNumber(card.benefit.after), saved: formatNumber(card.benefit.saved), ratio: card.benefit.ratio === null ? '—' : formatRatio(card.benefit.ratio) })
        : t('noBenefit')
      const statusNotice = card.status && card.status !== 'committed'
        ? t(card.status === 'unknown' ? 'statusUnknown' : card.status === 'pending' ? 'statusPending' : 'statusUnsubmitted')
        : null
      const drillControl = canDrill
        ? h('button', { type: 'button', className: 'dsh-cs-btn', 'aria-expanded': drilled, onClick: toggleDrillView }, drilled ? t('collapseChildren') : t('drillChildren', { count: card.children.length }))
        : null
      if (!full) {
        return h('div', { className: 'dsh-cs-wrap', 'data-context-staging-node': 'bar' },
          h('style', null, cardStyles),
          h('div', { className: 'dsh-cs-bar', role: 'group', 'aria-label': `${t('foldedBar')}: ${title}`, 'data-context-staging-card': card.id, 'data-context-staging-bar': card.id },
            h('span', { className: 'dsh-cs-badge' }, t('foldedBar')),
            h('span', { className: 'dsh-cs-bar-title' }, title),
            h('code', { className: 'dsh-cs-id' }, card.id),
            h('span', { className: 'dsh-cs-bar-conclusion', title: card.conclusion }, conclusion),
            h('button', { type: 'button', className: 'dsh-cs-btn dsh-cs-btn-primary', onClick: () => jumpTo(cardId) }, t('jump')),
            h('button', { type: 'button', className: 'dsh-cs-btn', onClick: openPanel }, t('openPanel')),
            isChild ? h('button', { type: 'button', className: 'dsh-cs-btn', onClick: () => jumpTo(parent) }, t('backParent')) : null,
            statusNotice ? h('span', { className: 'dsh-cs-notice', role: 'status' }, statusNotice) : null,
            notice ? h('span', { className: 'dsh-cs-notice', role: 'status' }, notice) : null))
      }
      const panelControl = h('button', { type: 'button', className: 'dsh-cs-btn', onClick: openPanel }, t('openPanel'))
      if (isChild && !details) {
        return h('div', { className: 'dsh-cs-wrap', 'data-context-staging-node': 'child' },
          h('style', null, cardStyles),
          h('section', { id: cardDomId(sid, card.id), tabIndex: -1, className: 'dsh-cs-card dsh-cs-child', role: 'group', 'aria-label': title,
            'data-context-staging-card': card.id, 'data-card-kind': card.kind, 'data-context-staging-node': 'child', 'data-context-staging-collapsed': 'true' },
            h('header', { className: 'dsh-cs-head' },
              h('div', { className: 'dsh-cs-heading' },
                h('span', { className: 'dsh-cs-kind' }, t(`kind.${card.kind}`)),
                h('span', { className: 'dsh-cs-title' }, title),
                h('code', { className: 'dsh-cs-id' }, card.id)),
              h('div', { className: 'dsh-cs-controls' },
                h('button', { type: 'button', className: 'dsh-cs-btn', 'aria-expanded': false, onClick: () => toggleDetails(state, card.id) }, t('expandDetails')),
                panelControl,
                drillControl,
                h('button', { type: 'button', className: 'dsh-cs-btn', onClick: () => jumpTo(parent) }, t('backParent')))),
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
            h('button', { type: 'button', className: 'dsh-cs-btn', 'aria-expanded': true, onClick: () => toggleDetails(state, card.id) }, t('collapseDetails')),
            panelControl,
            drillControl,
            h('button', { type: 'button', className: 'dsh-cs-btn', onClick: () => jumpTo(parent) }, t('backParent')))
        : h('div', { className: 'dsh-cs-controls' },
            h('button', { type: 'button', className: 'dsh-cs-btn', 'aria-pressed': minimal, onClick: () => { state.minimal = !minimal; notifyCards(state) } }, minimal ? t('standard') : t('minimal')),
            panelControl,
            drillControl)
      const body = !isChild && minimal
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
        h('style', null, cardStyles),
        h('section', { id: cardDomId(sid, card.id), tabIndex: -1, className: `dsh-cs-card${!isChild && minimal ? ' dsh-cs-minimal' : ''}${isChild ? ' dsh-cs-child' : ''}`, role: 'group', 'aria-label': title, 'data-context-staging-card': card.id, 'data-card-kind': card.kind, 'data-context-staging-node': 'full' },
          h('header', { className: 'dsh-cs-head' },
            h('div', { className: 'dsh-cs-heading' },
              h('span', { className: 'dsh-cs-kind' }, t(`kind.${card.kind}`)),
              h('span', { className: 'dsh-cs-title' }, title),
              h('code', { className: 'dsh-cs-id' }, card.id)),
            controls),
          notice ? h('div', { className: 'dsh-cs-notice', role: 'status' }, notice) : null,
          body,
          isConfirmedCard(card) && !isChild ? h('p', { className: 'dsh-cs-muted' }, t('nativeHistory')) : null))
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
          .cs-panel-stats summary { cursor: pointer; font-weight: 700; }
          .cs-panel-stats table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
          .cs-panel-stats :is(th, td) { padding: 3px; text-align: end; }
          .cs-panel-stats :is(th, td):first-child { text-align: start; }
          .cs-panel-stats tbody th { font-weight: 500; }
          .cs-panel-stats tbody tr { border-top: 1px solid var(--dsw-alias-border-l2, #d7dce5); }
          .cs-panel-stats dl { margin: 4px 0; }
          .cs-panel-stats dl div { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 4px 8px; }
          .cs-panel-stats dd { margin: 0; font-variant-numeric: tabular-nums; }
          .cs-panel-trend { display: grid; grid-auto-columns: minmax(0, 1fr); grid-auto-flow: column; align-items: end; gap: 3px; height: 40px; margin: 6px 0; padding: 0; list-style: none; }
          .cs-panel-trend li { height: var(--bar-height); min-height: 2px; background: var(--dsw-alias-state-business-primary, #3b6ef5); border-radius: 3px 3px 0 0; }
          .cs-panel-trend li.is-missing { height: 4px; background: transparent; border: 1px dashed var(--dsw-alias-label-secondary, #596273); }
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
        function sessionStatsContent(stats, tr) {
          if (!stats) return h('p', { className: 'cs-panel-status' }, tr('statsEmpty'))
          const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
          const number = value => Number.isFinite(value) ? format.format(value) : tr('statsUnavailable')
          const metricFields = [['input', 'statsInput'], ['uncached', 'statsUncached'], ['cached', 'statsCached'],
            ['cacheRead', 'statsCacheRead'], ['cacheWrite', 'statsCacheWrite']]
          const effects = [['compression', 'statsCompression'], ['management', 'statsManagement'],
            ['readbackAdded', 'statsReadbackAdded', true], ['readback', 'statsReadback'], ['recall', 'statsRecall', true]]
          const trendMax = Math.max(1, ...stats.trend.map(point => point.input ?? 0))
          return h(Fragment, null,
            h('p', { className: 'cs-panel-status' }, tr('statsRequests', { requests: number(stats.requests), attempts: number(stats.attempts) })),
            h('p', { className: 'cs-panel-status' }, tr('statsCurrent', { last: number(stats.trend.at(-1)?.input), pending: number(stats.pendingTokens) })),
            h('table', { 'aria-label': tr('statsTitle') },
              h('thead', null, h('tr', null, ...['statsTokens', 'statsAverage', 'statsPeak', 'statsSamples'].map(key =>
                h('th', { key, scope: 'col' }, tr(key))))),
              h('tbody', null, ...metricFields.map(([field, label]) => {
                const metric = stats.metrics[field]
                const count = metric?.count ?? 0
                return h('tr', { key: field }, h('th', { scope: 'row' }, tr(label)),
                  h('td', null, number(count ? metric.sum / count : null)), h('td', null, number(metric?.peak)),
                  h('td', null, `${number(count)}/${number(stats.requests)}`))
              }))),
            stats.trend.length ? h('div', { className: 'cs-panel-section' },
              h('h3', { className: 'cs-panel-section-title' }, tr('statsTrend')),
              h('ol', { className: 'cs-panel-trend', 'aria-label': tr('statsTrend') }, ...stats.trend.map(point => {
                const label = tr('statsTrendPoint', { request: number(point.request), tokens: number(point.input) })
                return h('li', { key: point.request, title: label, 'aria-label': label,
                  className: point.input === null ? 'is-missing' : undefined,
                  style: { '--bar-height': `${(point.input ?? 0) / trendMax * 100}%` } })
              }))) : null,
            h('div', { className: 'cs-panel-section' }, h('h3', { className: 'cs-panel-section-title' }, tr('statsEffects')),
              h('p', { className: 'cs-panel-desc' }, tr('statsEffectsNote')),
              h('dl', null, ...effects.map(([field, label, addsTokens]) => {
                const { count, measured, estimatedTokens } = stats[field]
                return h('div', { key: field }, h('dt', null, tr(label)), h('dd', null,
                  tr('statsChanges', { count: number(count) }), ' · ',
                  measured ? tr(addsTokens ? 'statsAdded' : 'statsRemoved', { tokens: number(estimatedTokens) }) : tr('statsUnavailable'),
                  measured && measured < count ? ' · ' + tr('statsMeasured', { measured: number(measured), count: number(count) }) : null))
              }))))
        }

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
          const [sessionCards, setSessionCards] = useState({ sessionId: null, status: 'loading', cards: [], error: null })
          const [selectedId, setSelectedId] = useState(null)
          const [query, setQuery] = useState('')
          const [kind, setKind] = useState('all')
          const [task, setTask] = useState('all')
          const [searchState, setSearchState] = useState({ sessionId: null, key: null, status: 'idle', cards: [], error: null })
          const [refreshNonce, setRefreshNonce] = useState(0)
          const [searchNonce, setSearchNonce] = useState(0)
          const [evidenceNonce, setEvidenceNonce] = useState(0)
          const [request, setRequest] = useState({ sourceSeq: null, block: 1, startLine: 1, lines: 80 })
          const [draftStart, setDraftStart] = useState('1')
          const [draftLines, setDraftLines] = useState('80')
          const [rangeNotice, setRangeNotice] = useState(null)
          const [evidence, setEvidence] = useState({ key: null, status: 'idle', data: null, code: null })
          const [wrap, setWrap] = useState(false)
          const [statsOpen, setStatsOpen] = useState(false)
          const [statsReport, setStatsReport] = useState(null)
          const [statsNonce, setStatsNonce] = useState(0)
          const visibleStats = statsReport?.sessionId === sessionId && statsReport.nonce === statsNonce ? statsReport : null
          useEffect(() => {
            if (!statsOpen || !sessionId) return
            const controller = new AbortController()
            const params = new URLSearchParams({ sessionId })
            fetch(`${statsEndpoint}?${params}`, { cache: 'no-store', signal: controller.signal })
              .then(response => {
                if (!response.ok) throw new Error('stats')
                return response.json()
              })
              .then(body => {
                if (!controller.signal.aborted) setStatsReport({ sessionId, nonce: statsNonce, stats: body.stats })
              }).catch(() => {
                if (!controller.signal.aborted) setStatsReport({ sessionId, nonce: statsNonce, error: true })
              })
            return () => controller.abort()
          }, [statsOpen, sessionId, statsNonce])
          const hasFilters = query.trim() !== '' || kind !== 'all' || task !== 'all'
          const searchKey = [sessionId, query.trim(), kind, task].join('\u0000')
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
            setEvidence({ key: null, status: 'idle', data: null, code: null })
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
            setEvidence({ key: null, status: 'idle', data: null, code: null })
            setSessionCards({ sessionId: null, status: 'loading', cards: [], error: null })
            setSearchState({ sessionId: null, key: null, status: 'idle', cards: [], error: null })
          }, [sessionId])
          useEffect(() => {
            if (!sessionId) { setSessionCards({ sessionId: null, status: 'error', cards: [], error: 'session' }); return }
            const controller = new AbortController()
            setSessionCards(previous => previous.sessionId === sessionId
              ? { ...previous, status: 'loading', error: null }
              : { sessionId, status: 'loading', cards: [], error: null })
            ;(async () => {
              try {
                const params = new URLSearchParams({ sessionId })
                const response = await fetch(`${cardsEndpoint}?${params}`, { cache: 'no-store', signal: controller.signal })
                if (!response.ok) throw new Error(`HTTP ${response.status}`)
                const body = await response.json()
                if (!Array.isArray(body?.cards)) throw new Error('Invalid card response')
                if (!controller.signal.aborted) setSessionCards({ sessionId, status: 'ready', cards: body.cards, error: null })
              } catch (error) {
                if (!controller.signal.aborted) setSessionCards({ sessionId, status: 'error', cards: [], error: error?.message || 'request failed' })
              }
            })()
            return () => controller.abort()
          }, [sessionId, refreshNonce])
          useEffect(() => {
            if (!sessionId || !hasFilters) { setSearchState({ sessionId, key: searchKey, status: 'idle', cards: [], error: null }); return }
            const controller = new AbortController()
            const timer = setTimeout(async () => {
              setSearchState({ sessionId, key: searchKey, status: 'loading', cards: [], error: null })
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
                if (!controller.signal.aborted) setSearchState({ sessionId, key: searchKey, status: 'ready', cards: body.cards, error: null })
              } catch (error) {
                if (!controller.signal.aborted) setSearchState({ sessionId, key: searchKey, status: 'error', cards: [], error: error?.message || 'request failed' })
              }
            }, query.trim() ? 180 : 0)
            return () => { clearTimeout(timer); controller.abort() }
          }, [sessionId, query, kind, task, hasFilters, searchKey, searchNonce])
          useEffect(() => {
            if (!navCardId) return
            setQuery('')
            setKind('all')
            setTask('all')
            selectCard(navCardId)
            setSearchNonce(value => value + 1)
          }, [navCardId, navRevision, sessionId])
          useEffect(() => {
            if (sessionCards.sessionId !== sessionId || sessionCards.status !== 'ready' || selectedId || !sessionCards.cards.length) return
            setSelectedId(sessionCards.cards[0].id)
          }, [sessionCards, selectedId, sessionId])
          const currentSessionCards = sessionCards.sessionId === sessionId
            ? sessionCards : { status: 'loading', cards: [], error: null }
          const currentSearch = searchState.sessionId === sessionId && searchState.key === searchKey
            ? searchState : { status: hasFilters ? 'loading' : 'idle', cards: [], error: null }
          const knownCards = currentSessionCards.cards
          const selectedCard = selectedId ? knownCards.find(card => card.id === selectedId) || null : null
          const entries = selectedCard && Array.isArray(selectedCard.entries) ? selectedCard.entries : []
          const evidenceSourceSeq = entries.length ? (request.sourceSeq === null ? entries[0].seq : request.sourceSeq) : null
          const evidencePossible = !!(sessionId && selectedCard && selectedCard.kind !== 'parent' && entries.length)
          const evidenceKey = [sessionId, selectedCard?.id ?? '', request.block, request.startLine, request.lines, evidenceSourceSeq ?? ''].join('\u0000')
          useEffect(() => {
            if (!evidencePossible) { setEvidence({ key: evidenceKey, status: 'idle', data: null, code: null }); return }
            const controller = new AbortController()
            setEvidence({ key: evidenceKey, status: 'loading', data: null, code: null })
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
                if (!response.ok) { setEvidence({ key: evidenceKey, status: 'error', data: null, code: body?.error || 'evidence' }); return }
                if (!body || body.cardId !== selectedCard.id || body.sourceSeq !== evidenceSourceSeq || body.block !== request.block) {
                  setEvidence({ key: evidenceKey, status: 'error', data: null, code: 'evidence' }); return
                }
                setEvidence({ key: evidenceKey, status: 'ready', data: body, code: null })
              } catch (error) {
                if (!controller.signal.aborted && error?.name !== 'AbortError') setEvidence({ key: evidenceKey, status: 'error', data: null, code: 'network' })
              }
            })()
            return () => controller.abort()
          }, [sessionId, selectedCard?.id, selectedCard?.kind, evidencePossible, evidenceSourceSeq, request.block, request.startLine, request.lines, evidenceNonce, evidenceKey])
          const currentEvidence = evidence.key === evidenceKey ? evidence
            : (evidencePossible ? { status: 'loading', data: null, code: null } : { status: 'idle', data: null, code: null })
          const results = hasFilters
            ? (currentSearch.status === 'ready' ? currentSearch.cards : [])
            : (currentSessionCards.cards || [])
          const tasks = [...new Set(knownCards.map(card => card.task).filter(task => typeof task === 'string' && task))].sort()
          if (task !== 'all' && !tasks.includes(task)) tasks.push(task)
          const selectedHidden = hasFilters && currentSearch.status === 'ready' && selectedId && selectedCard && !currentSearch.cards.some(card => card.id === selectedId)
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
            if (currentEvidence.status === 'ready' && currentEvidence.data && currentEvidence.data.block === request.block && start > currentEvidence.data.totalLines) {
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
          let detailContent = null
      if (selectedId && !selectedCard) {
        if (currentSessionCards.status === 'loading') detailContent = h('p', { className: 'cs-panel-status', role: 'status' }, tr('panelLoadingCard'))
        else if (currentSessionCards.status === 'error') detailContent = null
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
              if (currentEvidence.status === 'ready' && currentEvidence.data) {
                const data = currentEvidence.data
                evidenceControls.push(h('div', { key: 'blockbar', className: 'cs-panel-blockbar' },
                  h('button', { type: 'button', className: 'cs-panel-btn', disabled: data.block <= 1, onClick: () => changeBlock(Math.max(1, data.block - 1)) }, tr('panelPrevBlock')),
                  h('span', { className: 'cs-panel-rangeinfo' }, tr('panelBlockStatus', { block: data.block, total: data.totalBlocks })),
                  h('button', { type: 'button', className: 'cs-panel-btn', disabled: data.block >= data.totalBlocks, onClick: () => changeBlock(Math.min(data.totalBlocks, data.block + 1)) }, tr('panelNextBlock')),
                  h('button', { type: 'button', className: 'cs-panel-btn', 'aria-pressed': wrap, onClick: () => setWrap(value => !value) }, tr('panelWrap'))))
                evidenceControls.push(h('div', { key: 'origin', className: 'cs-panel-origin' },
                  h('span', { className: `cs-panel-badge ${data.origin === 'display-snapshot' ? 'cs-panel-badge-snapshot' : 'cs-panel-badge-reference'}` }, data.origin === 'display-snapshot' ? tr('originSnapshot') : tr('originSessionReference')),
                  h('span', { className: 'cs-panel-meta' }, tr('panelSourceLabel', { seq: data.sourceSeq, type: data.sourceType }))))
                evidenceControls.push(h('p', { key: 'origin-note', className: 'cs-panel-note' }, data.origin === 'display-snapshot' ? tr('panelSnapshotNote') : tr('panelReferenceNote')))
                if (data.hasUnverifiedNotice === true || data.officialNotice) {
                  evidenceControls.push(h('p', { key: 'temporary', className: 'cs-panel-callout', role: 'note' }, tr('panelUnverifiedNotice')))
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
              } else if (currentEvidence.status === 'error') {
                evidenceControls.push(h('div', { key: 'evidence-error', className: 'cs-panel-alert', role: 'alert' },
                  h('p', null, evidenceErrorText(currentEvidence.code)),
                  h('button', { type: 'button', className: 'cs-panel-btn', onClick: () => setEvidenceNonce(value => value + 1) }, tr('panelRetry'))))
              } else {
                evidenceControls.push(h('p', { key: 'evidence-loading', className: 'cs-panel-status', role: 'status' }, tr('panelEvidenceLoading')))
              }
              if (rangeNotice && currentEvidence.status !== 'ready') evidenceControls.push(h('p', { key: 'range-alert-2', className: 'cs-panel-alert', role: 'alert' }, rangeNotice))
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
                h('p', { className: 'cs-panel-note' }, tr('panelConclusionNote')),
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
            detailContent = h('p', { className: 'cs-panel-status' }, currentSessionCards.status === 'loading' ? tr('panelLoadingCard') : '')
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
            h('details', { className: 'cs-panel-box cs-panel-stats', onToggle: event => {
              setStatsOpen(event.currentTarget.open)
              if (!event.currentTarget.open) setStatsReport(null)
            } }, h('summary', null, tr('statsTitle')), statsOpen ? h('div', null,
              h('p', { className: 'cs-panel-desc' }, tr('statsScope')),
              h('button', { type: 'button', className: 'cs-panel-btn', disabled: !visibleStats,
                onClick: () => setStatsNonce(value => value + 1) }, tr('panelRefresh')),
              !sessionId ? h('p', { className: 'cs-panel-status' }, tr('statsUnavailable')) :
                !visibleStats ? h('p', { role: 'status' }, tr('statsLoading')) :
                  visibleStats.error ? h('p', { role: 'alert' }, tr('statsError')) : sessionStatsContent(visibleStats.stats, tr)) : null),
            h('section', { className: 'cs-panel-box cs-panel-listbox', 'aria-label': tr('panelCardsList') },
              h('div', { className: 'cs-panel-listhead' },
                h('span', { className: 'cs-panel-count' }, tr('panelResultCount', { count: results.length, total: knownCards.length })),
                hasFilters && currentSearch.status === 'loading' ? h('span', { className: 'cs-panel-status', role: 'status' }, tr('panelSearchLoading')) : null),
              currentSessionCards.status === 'error'
                ? h('div', { className: 'cs-panel-alert', role: 'alert' }, h('p', null, tr('panelLoadError')), h('button', { type: 'button', className: 'cs-panel-btn', onClick: refresh }, tr('panelRetry')))
                : hasFilters && currentSearch.status === 'error'
                  ? h('div', { className: 'cs-panel-alert', role: 'alert' }, h('p', null, tr('panelLoadError')), h('button', { type: 'button', className: 'cs-panel-btn', onClick: () => setSearchNonce(value => value + 1) }, tr('panelRetry')))
                  : hasFilters && (currentSearch.status === 'loading' || currentSearch.status === 'idle')
                    ? h('p', { className: 'cs-panel-status', role: 'status' }, tr('panelSearchLoading'))
                    : !hasFilters && currentSessionCards.status === 'loading' && !knownCards.length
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

    function BehaviorSettings({ t }) {
      const [open, setOpen] = useState(false)
      const [report, setReport] = useState(null)
      const [scope, setScope] = useState('')
      const [draft, setDraft] = useState({})
      const [status, setStatus] = useState(null)
      const [saving, setSaving] = useState(false)
      const activeRequest = useRef(null)
      const settingsTitle = useId()
      const feedback = useRef(null)
      const scopeValues = (data, path) => path ? (data?.workspaces.find(item => item.path === path)?.overrides ?? {}) : (data?.global ?? {})
      const load = useCallback(async (signal, path) => {
        const response = await fetch(settingsEndpoint, { signal })
        if (!response.ok) throw new Error('settings')
        const result = await response.json()
        if (signal.aborted) return
        setReport(result)
        setDraft(scopeValues(result, path))
      }, [])
      useEffect(() => {
        if (!open) return
        const request = new AbortController()
        activeRequest.current = request
        setStatus(null)
        void load(request.signal, '').catch(() => { if (!request.signal.aborted) setStatus('runtimeLoadError') })
        return () => activeRequest.current?.abort()
      }, [open, load])
      useEffect(() => {
        if (status === 'runtimeInvalid' || status === 'runtimeRejected') feedback.current?.focus()
      }, [status])
      const baseline = scopeValues(report, scope)
      const changed = Object.fromEntries([...new Set([...Object.keys(baseline), ...Object.keys(draft)])]
        .filter(key => draft[key] !== baseline[key]).map(key => [key, draft[key] ?? null]))
      async function save(event) {
        event.preventDefault()
        const values = Object.fromEntries(Object.entries(changed).map(([key, value]) => [key,
          typeof report.global[key] === 'number' && value !== null ? Number(value) : value]))
        if (Object.entries(changed).some(([key, value]) => typeof report.global[key] === 'number' && value === '')) {
          return setStatus('runtimeInvalid')
        }
        const request = new AbortController()
        activeRequest.current = request
        setSaving(true)
        setStatus(null)
        try {
          const response = await fetch(settingsEndpoint, { method: 'PUT', signal: request.signal,
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...(scope && { workspace: scope }), values }) })
          if (request.signal.aborted) return
          if (!response.ok) return setStatus(response.status === 400 ? 'runtimeInvalid' : 'runtimeRejected')
          setStatus('runtimeSaved')
          await load(request.signal, scope)
        } catch {
          if (!request.signal.aborted) setStatus('runtimeRejected')
        } finally {
          if (!request.signal.aborted) setSaving(false)
        }
      }
      function setting(key) {
        const label = t(key === 'enabled' ? 'enabledLabel' : key)
        const inherited = report.global[key]
        const overridden = Object.hasOwn(draft, key)
        const current = draft[key] ?? inherited
        const set = value => setDraft(previous => ({ ...previous, [key]: value }))
        const disabled = Boolean(saving || !report.canSave || (scope && !overridden))
        const control = typeof inherited === 'boolean'
          ? h('select', { value: String(current), disabled, onChange: event => set(event.target.value === 'true') },
            h('option', { value: 'true' }, t('enabled')), h('option', { value: 'false' }, t('disabled')))
          : h('input', { type: typeof inherited === 'number' ? 'number' : 'text', step: 'any',
            value: current, disabled, onChange: event => set(event.target.value) })
        return h('div', { key }, h('label', null, label, control), scope && h('label', null,
          h('span', null, h('input', { type: 'checkbox', checked: overridden, disabled: saving || !report.canSave,
            'aria-label': `${t('useWorkspaceValue')} · ${label}`, onChange: event => {
              if (event.target.checked) set(inherited)
              else setDraft(({ [key]: ignored, ...previous }) => previous)
            } }), t('useWorkspaceValue'))))
      }
      return h('details', { className: 'quota-panel', onToggle: event => {
        const next = event.currentTarget.open
        if (!next) { setScope(''); setReport(null); setSaving(false) }
        setOpen(next)
      } },
        h('summary', { id: settingsTitle }, t('runtimeSettings')),
        (status || (open && !report)) && h('p', { role: 'status', ref: feedback, tabIndex: -1 }, t(status ?? 'loading')),
        report && h('form', { onSubmit: save, 'aria-labelledby': settingsTitle },
          h('p', null, t(report.toolSet === 'full' ? 'toolSetFull' : report.toolSet === 'minimal' ? 'toolSetMinimal' : 'toolSetUnavailable')),
          h('label', { className: 'settings-scope' }, t('settingsScope'),
            h('select', { value: scope, disabled: saving, onChange: event => {
              const path = event.target.value
              setStatus(null)
              setScope(path)
              setDraft(scopeValues(report, path))
            } }, h('option', { value: '' }, t('globalSettings')),
            ...report.workspaces.map(({ path, title }) => h('option', { key: path, value: path }, title === path ? title : `${title} · ${path}`)))),
          ...Object.entries(settingsGroups).filter(([group]) => !scope || group !== 'embeddingSettings').map(([group, keys]) =>
            h('fieldset', { key: group }, h('legend', null, t(group)), h('div', { className: 'quota-grid settings-grid' }, ...keys.map(setting)))),
          report.canSave ? h('button', { type: 'submit', disabled: saving || !Object.keys(changed).length }, t('saveRuntimeSettings')) :
            h('p', { role: 'status' }, t('runtimeReadOnly'))))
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
      const [orphanReport, setOrphanReport] = useState(null)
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
        setOrphanReport(null)
        try {
          const response = await fetch(deleting ? `${endpoint}?${new URLSearchParams(selection)}` : endpoint, {
            ...(deleting ? { method: 'DELETE', headers: { 'X-Context-Staging-Confirm': `delete-${selection.scope}` } } : {}),
            signal: operation.signal,
          })
          if (operation.signal.aborted) return
          if (deleting && response.status === 409) {
            setStatus(selection.scope === 'orphan' ? 'orphanChanged' : 'running')
            if (selection.scope !== 'orphan') setReport(current => ({ ...current, sessions: current.sessions.map(row =>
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
            setStatus({ session: 'deleted', evidence: 'evidenceCleared', card: 'cardDeleted', orphan: 'deleted' }[selection.scope])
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
      async function checkOrphans() {
        controller.current?.abort()
        const operation = new AbortController()
        controller.current = operation
        setSelected(null)
        setStatus(null)
        setOrphanReport(null)
        setPending('checkingOrphans')
        try {
          const response = await fetch(`${endpoint}?check=orphaned`, { signal: operation.signal })
          if (!response.ok) throw new Error('orphan-check')
          const result = await response.json()
          if (!operation.signal.aborted) setOrphanReport(result)
        } catch {
          if (!operation.signal.aborted) setStatus('orphanCheckError')
        } finally {
          if (!operation.signal.aborted) setPending(null)
        }
      }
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
          h('p', { id: warningId }, t({ session: 'warning', evidence: 'evidenceWarning', card: 'cardWarning', orphan: 'orphanWarning' }[selected.scope])),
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
          h('div', { className: 'storage-confirm' }, ...Object.entries({ evidence: 'evidence', card: 'card', session: 'remove',
            ...(orphanReport?.orphans.includes(row.sessionId) && { orphan: 'removeOrphan' }),
          }).map(([scope, key]) => h('button', {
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
        h(BehaviorSettings, { t }),
        usageInfo,
        report?.sessions.length > 0 && h('button', { type: 'button', disabled: !!pending, onClick: () => void checkOrphans() }, t('checkOrphans')),
        orphanReport && h('p', { role: 'status' }, orphanReport.orphans.length ?
          `${t('orphansFound')} (${orphanReport.orphans.length})` : t('noOrphans'),
          orphanReport.unknown > 0 ? ` · ${t('orphanUnknown')} (${orphanReport.unknown})` : null),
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
        ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: 'context-staging-recall', locale: cardsLocale }, RecallView))
        ctx.inject(['uiConversation'], scope => {
          scope.effect(() => scope.uiConversation.events.register(cardNodeDefinition))
        })
        const panelText = key => {
          try {
            if (typeof ctx.locale?.bind === 'function') return ctx.locale.bind(cardsLocale)(key)
          } catch {}
          const language = ctx.locale?.language || ctx.locale?.locale || 'zh'
          return (cardDictionaries[language] || cardDictionaries.zh)[key] || key
        }
        ctx.inject(['sidebarRightTabs'], scope => {
          try {
            scope.effect(() => scope.sidebarRightTabs.register({
              id: panelTypeId, kind: panelKind,
              title: () => panelText('panelTitle'),
              guide: [{ id: 'open', order: 55, title: () => panelText('panelTitle'), description: () => panelText('panelDescription') }],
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
