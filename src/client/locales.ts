/**
 * `redo` namespace dictionaries.
 *
 * Both dictionaries carry the same keys, enforced by `en` being typed against
 * the Chinese one: a key added in one language and forgotten in the other is a
 * compile error instead of an untranslated label in the product.
 *
 * Copy stays short and plain: one clear question, at most one file-status
 * clause, and direct action verbs. Internal storage or host terms do not belong
 * in the UI.
 */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'action.retract': '撤回',
  'action.retractHint': '撤回此消息及之后的对话，原文放回输入框',
  'action.retry': '重新生成',
  'action.retryHint': '撤回此消息及之后的对话，用同样内容重新回答',
  'action.unsupported': '暂不支持带文件附件的消息',
  'action.running': '正在生成，请先停止',
  'action.busy': '正在处理上一项操作',
  'confirm.retractTitle': '确认撤回',
  'confirm.retractText': '撤回此消息及之后的 {count} 轮？',
  'confirm.retractLatest': '撤回此消息？',
  'confirm.retractUnknown': '撤回此消息及之后的内容？',
  'confirm.retryTitle': '确认重新生成',
  'confirm.retryText': '重新生成并撤回之后的 {count} 轮？',
  'confirm.retryLatest': '重新生成此回复？',
  'confirm.retryUnknown': '重新生成并撤回之后的内容？',
  'confirm.retractReplace': '将替换输入框草稿',
  'confirm.snapshots': '可还原 {count} 个文件（不含终端改动）',
  'confirm.snapshotsPartial': '仅部分文件有快照（不含终端改动）',
  'confirm.snapshotsUnknown': '快照待提交时校验（不含终端改动）',
  'confirm.cancel': '取消',
  'confirm.retract': '撤回',
  'confirm.retractOnly': '仅撤回对话',
  'confirm.retractAndRestore': '撤回并还原文件',
  'confirm.retry': '重新生成',
  'confirm.retryOnly': '仅重新生成',
  'confirm.retryAndRestore': '重新生成并还原文件',
  'restore.files': '改动了文件（不含终端改动）',
  'restore.maybe': '可能改动了文件（不含终端改动）',
  'restore.onlyFiles': '仅还原文件',
  'restore.result': '已还原 {restored} 个文件，删除 {removed} 个，跳过 {skipped} 个',
  'recovery.text': '消息已撤回，原文未能自动填入输入框',
  'recovery.adopt': '填入输入框',
  'recovery.discard': '丢弃',
  'panel.images': '（{count} 张图片）',
  'panel.busy': '正在处理…',
  'feedback.dismiss': '关闭',
  'error.notOpen': '会话尚未打开，请稍后重试',
  'error.rejected': '操作未执行',
  'error.command': '未检测到撤回命令，请确认插件已加载',
  'error.superseded': '此消息已被撤回',
  'error.running': '正在生成，请先停止',
  'error.attachment': '图片读取失败，未做任何改动',
  'error.attachmentBusy': '输入框当前无法添加附件，内容已保留在上方',
  'error.changed': '对话内容已变化，请重新确认',
  'error.draft': '输入框暂时无法写入，内容已保留在上方',
} satisfies Record<string, string>

/** The redo namespace key union. */
export type RedoKey = keyof typeof zh

/** English dictionary. */
export const en: Record<RedoKey, string> = {
  'action.retract': 'Retract',
  'action.retractHint': 'Retract this message and later turns, putting the text back in the composer',
  'action.retry': 'Regenerate',
  'action.retryHint': 'Drop this message and later turns, then answer it again',
  'action.unsupported': 'Messages with file attachments are not supported yet',
  'action.running': 'Generating — stop first',
  'action.busy': 'Another action is in progress',
  'confirm.retractTitle': 'Confirm retraction',
  'confirm.retractText': 'Retract this message and {count} later turns?',
  'confirm.retractLatest': 'Retract this message?',
  'confirm.retractUnknown': 'Retract this message and everything after it?',
  'confirm.retryTitle': 'Confirm regenerate',
  'confirm.retryText': 'Regenerate and drop {count} later turns?',
  'confirm.retryLatest': 'Regenerate this reply?',
  'confirm.retryUnknown': 'Regenerate and drop everything after it?',
  'confirm.retractReplace': 'Replaces current draft',
  'confirm.snapshots': '{count} file(s) restorable (terminal edits excluded)',
  'confirm.snapshotsPartial': 'Partial file snapshots (terminal edits excluded)',
  'confirm.snapshotsUnknown': 'Snapshots verified on submit (terminal edits excluded)',
  'confirm.cancel': 'Cancel',
  'confirm.retract': 'Retract',
  'confirm.retractOnly': 'Conversation only',
  'confirm.retractAndRestore': 'Retract & restore files',
  'confirm.retry': 'Regenerate',
  'confirm.retryOnly': 'Regenerate only',
  'confirm.retryAndRestore': 'Regenerate & restore files',
  'restore.files': 'Files changed (terminal edits excluded)',
  'restore.maybe': 'Files may have changed (terminal edits excluded)',
  'restore.onlyFiles': 'Restore files only',
  'restore.result': 'Restored {restored}, removed {removed}, skipped {skipped}',
  'recovery.text': 'Message retracted — could not fill composer automatically',
  'recovery.adopt': 'Put in composer',
  'recovery.discard': 'Discard',
  'panel.images': '({count} images)',
  'panel.busy': 'Working…',
  'feedback.dismiss': 'Dismiss',
  'error.notOpen': 'Session is not open yet; try again in a moment',
  'error.rejected': 'Action was rejected',
  'error.command': 'Retract command unavailable; check that the plugin is loaded',
  'error.superseded': 'This message was already retracted',
  'error.running': 'Still generating — stop first',
  'error.attachment': 'Could not read image; nothing was changed',
  'error.attachmentBusy': 'Composer cannot accept attachments right now; content kept above',
  'error.changed': 'Conversation changed; please confirm again',
  'error.draft': 'Composer could not accept text right now; content kept above',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Copy owned by the user-message redo actions. */
    redo: RedoKey
  }
}
