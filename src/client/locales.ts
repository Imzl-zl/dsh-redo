/**
 * `redo` namespace dictionaries.
 *
 * Both dictionaries carry the same keys, enforced by `en` being typed against
 * the Chinese one: a key added in one language and forgotten in the other is a
 * compile error instead of an untranslated label in the product.
 *
 * `撤回` is the whole interaction now — an immediate, permanent retraction — so
 * there is no arm/edit vocabulary left: a label that promised "sending will
 * replace it" described a second step this plugin no longer has.
 */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'action.retract': '撤回',
  'action.retractHint': '把这条消息和它之后的对话从上下文里撤掉，撤回后无法恢复',
  'action.retry': '重新生成',
  'action.retryHint': '撤掉这条消息和它之后的对话，用同样的内容重新回答',
  'action.unsupported': '带文件的消息暂不支持撤回或重新生成',
  'action.running': '回答生成中，先停止再操作',
  'action.copy': '复制',
  'action.copied': '已复制',
  'action.copyEmpty': '这条消息没有可复制的文字',
  'confirm.retractTitle': '确认撤回',
  'confirm.retractText': '这条消息和它之后的 {count} 轮会一起被撤掉，界面上也会消失，且无法恢复',
  'confirm.retractLatest': '这条消息和它的回答会从时间线撤掉，且无法恢复',
  'confirm.retractUnknown': '这条消息之后的内容会被撤掉，界面上也会消失，且无法恢复',
  'confirm.retryTitle': '确认重新生成',
  'confirm.retryText': '这条消息之后的 {count} 轮会被撤掉，界面上也会消失，且无法恢复',
  'confirm.retryLatest': '这条消息会被新的回答取代，原回答从时间线撤掉',
  'confirm.retryUnknown': '这条消息之后的内容会被撤掉，界面上也会消失，且无法恢复',
  'confirm.retractReplace': '输入框里现有的内容会被替换',
  'confirm.cancel': '取消',
  'confirm.retractOnly': '仅撤回对话',
  'confirm.retractAndRestore': '撤回并恢复文件',
  'confirm.retryOnly': '重新生成',
  'confirm.retryAndRestore': '重新生成并恢复文件',
  'restore.files': '这条消息或之后的轮次改动了文件',
  'restore.onlyFiles': '仅恢复文件',
  'restore.shellNote': '仅还原文件工具改动，终端命令改动无法自动还原',
  'restore.result': '已恢复 {restored} 个文件，删除 {removed} 个，跳过 {skipped} 个',
  'error.notOpen': '会话尚未打开，请稍后重试',
  'error.rejected': '操作失败，宿主没有同意这次操作',
  'error.command': '宿主没有挂载撤回命令，请确认插件在宿主侧已加载',
  'error.superseded': '这条消息已经被撤回替换，无法再次操作',
  'error.running': '回答还在生成，先停止再操作',
  'error.attachment': '图片读取失败，已停止操作，什么都没有改动',
} satisfies Record<string, string>

/** The redo namespace key union. */
export type RedoKey = keyof typeof zh

/** English dictionary. */
export const en: Record<RedoKey, string> = {
  'action.retract': 'Retract',
  'action.retractHint': 'Retract this message and everything after it from the context; a retraction cannot be undone',
  'action.retry': 'Regenerate',
  'action.retryHint': 'Drop this message and everything after it, then answer the same text again',
  'action.unsupported': 'Messages with file attachments cannot be retracted or regenerated yet',
  'action.running': 'Generating — stop the answer before acting',
  'action.copy': 'Copy',
  'action.copied': 'Copied',
  'action.copyEmpty': 'This message has no text to copy',
  'confirm.retractTitle': 'Confirm retraction',
  'confirm.retractText': 'This message and the {count} turns after it leave the transcript, with no way back',
  'confirm.retractLatest': 'This message and its answer leave the transcript, with no way back',
  'confirm.retractUnknown': 'Everything from this message on leaves the transcript, with no way back',
  'confirm.retryTitle': 'Confirm regenerate',
  'confirm.retryText': 'The {count} turns after this message will be dropped and leave the transcript, with no way back',
  'confirm.retryLatest': 'This message is replaced by a new answer; the old one leaves the transcript',
  'confirm.retryUnknown': 'Everything after this message will be dropped and leave the transcript, with no way back',
  'confirm.retractReplace': 'What is already in the composer will be replaced',
  'confirm.cancel': 'Cancel',
  'confirm.retractOnly': 'Retract the conversation',
  'confirm.retractAndRestore': 'Retract and restore files',
  'confirm.retryOnly': 'Regenerate',
  'confirm.retryAndRestore': 'Regenerate and restore files',
  'restore.files': 'This message or a later turn changed files',
  'restore.onlyFiles': 'Restore files only',
  'restore.shellNote': 'Only file-tool changes are restored; edits made by terminal commands cannot be undone automatically',
  'restore.result': 'Restored {restored} files, deleted {removed}, skipped {skipped}',
  'error.notOpen': 'The session is not open yet; try again in a moment',
  'error.rejected': 'The action failed; the host did not accept it',
  'error.command': 'The host did not register the retract command; check that the plugin is loaded host-side',
  'error.superseded': 'This message was already replaced by a retraction, so it cannot be retracted again',
  'error.running': 'The answer is still generating; stop it first',
  'error.attachment': 'An image could not be read back, so nothing was changed',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Copy owned by the user-message redo actions. */
    redo: RedoKey
  }
}

