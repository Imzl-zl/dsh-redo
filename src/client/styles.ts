/**
 * Plugin-owned browser stylesheet.
 *
 * Styles only this plugin's own seats and hide marker:
 * - native 28x28 icon buttons inside `conversation.chat.user-actions` (plus
 *   hover-row reveal retention via `[data-action-ongoing]`);
 * - compact fallback action rows inside `conversation.chat.turnTail`;
 * - the anchored confirmation popover next to the clicked trigger button;
 * - the sticky busy / recovery / feedback (and unanchored fallback confirmation)
 *   panel in `conversation.input.dock`.
 *
 * @module dsh-redo/client/styles
 */

export const CSS = `
[data-dsh-redo-hidden] { display: none !important; }
@media (hover: hover) {
  :is([data-chat-flow-kind='user'], [data-chat-flow-kind='steering']) [data-clock='start']:has([data-action-ongoing]) {
    opacity: 1 !important;
  }
}
.dsh-redo-tail { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-redo-tail-entry { display: flex; flex-direction: column; min-width: 0; }
.dsh-redo-tail-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dsh-redo-tail-quote {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px;
}
.dsh-redo-tail-index {
  display: inline-flex; align-items: center; justify-content: center; min-width: 16px; height: 16px;
  margin-right: 4px; padding: 0 4px; border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.dsh-redo-tail-actions { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 4px; }
.dsh-redo-action {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  height: calc(24px + var(--dsh-content-font-delta, 0px)); padding: 0 7px;
  border: none; border-radius: var(--dsw-radius-sm);
  background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer;
  font: inherit; font-size: 12px; line-height: 1; white-space: nowrap;
  transition: background .1s ease, color .1s ease;
}
.dsh-redo-action svg {
  width: calc(13px + var(--dsh-content-font-delta, 0px));
  height: calc(13px + var(--dsh-content-font-delta, 0px));
  flex: none;
}
.dsh-redo-icon-action {
  width: calc(28px + var(--dsh-content-font-delta, 0px));
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 6px;
  gap: 0;
}
.dsh-redo-icon-action svg {
  width: calc(15px + var(--dsh-content-font-delta, 0px));
  height: calc(15px + var(--dsh-content-font-delta, 0px));
}
@media (hover: hover) {
  .dsh-redo-action:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
  .dsh-redo-action[data-unavailable]:hover { color: var(--dsw-alias-label-tertiary); background: transparent; }
}
.dsh-redo-action[data-unavailable] { cursor: not-allowed; opacity: .4; }
.dsh-redo-action[data-busy] { opacity: .55; cursor: progress; }
@keyframes dsh-redo-popover-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
.dsh-redo-popover {
  position: fixed;
  top: 0;
  left: 0;
  z-index: 120;
  box-sizing: border-box;
  min-width: 224px;
  max-width: min(440px, calc(100vw - 24px));
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg, var(--dsw-radius-md));
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  box-shadow: var(--dsw-elevation-prominent, var(--dsw-shadow-lv3, 0 8px 24px rgba(0, 0, 0, 0.28)));
  font-size: 12px;
  line-height: 18px;
  outline: none;
  animation: dsh-redo-popover-in 90ms ease-out;
}
@media (prefers-reduced-motion: reduce) {
  .dsh-redo-popover { animation: none; }
}
.dsh-redo-popover:focus-visible {
  box-shadow: 0 0 0 2px var(--dsw-alias-state-focus-primary, var(--dsw-alias-interactive-bg-hover)),
    var(--dsw-elevation-prominent, var(--dsw-shadow-lv3, 0 8px 24px rgba(0, 0, 0, 0.28)));
}
.dsh-redo-popover .dsh-redo-panel-stack { gap: 8px; }
.dsh-redo-popover .dsh-redo-panel-head { flex-direction: column; gap: 2px; }
.dsh-redo-panel {
  display: block; box-sizing: border-box;
  width: calc(100% - var(--dsh-composer-side-clearance, 0px) * 2);
  max-width: var(--dsh-composer-card-max-width, 100%);
  margin: 0 auto 6px; padding: 9px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg, var(--dsw-radius-md));
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary);
  font-size: 12px; line-height: 18px; outline: none;
}
.dsh-redo-panel:focus-visible { box-shadow: 0 0 0 2px var(--dsw-alias-state-focus-primary, var(--dsw-alias-interactive-bg-hover)); }
.dsh-redo-panel-stack { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.dsh-redo-panel-inline {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 6px 12px; min-width: 0;
}
.dsh-redo-panel-head {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 6px; min-width: 0;
}
.dsh-redo-panel-text { margin: 0; color: var(--dsw-alias-label-primary); font-weight: 500; }
.dsh-redo-panel-meta { color: var(--dsw-alias-label-tertiary); min-width: 0; }
.dsh-redo-panel-note { overflow-wrap: anywhere; }
.dsh-redo-tool-block { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-redo-tool-names, .dsh-redo-tool-list { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
.dsh-redo-tool-name {
  display: inline-block; min-width: 0; max-width: 100%; padding: 0 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px; line-height: 16px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.dsh-redo-tool-list .dsh-redo-tool-name { white-space: normal; overflow: visible; overflow-wrap: anywhere; }
.dsh-redo-tool-details { min-width: 0; }
.dsh-redo-tool-details > summary {
  cursor: pointer; color: var(--dsw-alias-label-secondary); width: fit-content;
  border-radius: var(--dsw-radius-sm);
}
.dsh-redo-tool-details > summary:focus-visible {
  outline: 2px solid var(--dsw-alias-state-focus-primary, var(--dsw-alias-interactive-bg-hover));
  outline-offset: 2px;
}
.dsh-redo-tool-details[open] > summary { margin-bottom: 4px; }
.dsh-redo-path-block { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-redo-path-details { min-width: 0; }
.dsh-redo-path-details > summary {
  cursor: pointer; color: var(--dsw-alias-label-secondary); width: fit-content;
  border-radius: var(--dsw-radius-sm);
}
.dsh-redo-path-details > summary:focus-visible {
  outline: 2px solid var(--dsw-alias-state-focus-primary, var(--dsw-alias-interactive-bg-hover));
  outline-offset: 2px;
}
.dsh-redo-path-details[open] > summary { margin-bottom: 4px; }
.dsh-redo-path-groups {
  display: flex; flex-direction: column; gap: 6px; min-width: 0;
  max-height: 180px; overflow: auto;
}
.dsh-redo-path-group { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dsh-redo-path-group-title { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; }
.dsh-redo-path-list { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dsh-redo-path {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}
.dsh-redo-path-more, .dsh-redo-path-review {
  margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px;
  overflow-wrap: anywhere;
}
.dsh-redo-panel-quote {
  margin: 0; padding-left: 8px; border-left: 2px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-tertiary); min-width: 0;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.dsh-redo-panel-actions {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px;
}
.dsh-redo-panel-inline .dsh-redo-panel-actions { flex: none; }
.dsh-redo-action-secondary { margin-right: auto; }
.dsh-redo-recovery {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 8px 12px; min-width: 0;
}
.dsh-redo-button {
  height: 26px; padding: 0 10px; border-radius: var(--dsw-radius-md); cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2); background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; white-space: nowrap;
  transition: background .1s ease, border-color .1s ease, color .1s ease;
}
.dsh-redo-button:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-3); }
.dsh-redo-button:disabled { opacity: .45; cursor: not-allowed; }
.dsh-redo-primary { border-color: transparent; background: var(--dsw-alias-interactive-bg-hover); }
.dsh-redo-subtle { border-color: transparent; color: var(--dsw-alias-label-secondary); }
.dsh-redo-subtle:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-redo-danger {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent);
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-state-error-primary);
}
.dsh-redo-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 22%, transparent);
}
.dsh-redo-link {
  flex: none; padding: 2px 6px; border: none; border-radius: var(--dsw-radius-sm);
  background: transparent; cursor: pointer;
  color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; white-space: nowrap;
}
.dsh-redo-link:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-redo-link:disabled { opacity: .45; cursor: not-allowed; }
.dsh-redo-panel-error, .dsh-redo-panel-result {
  display: flex; align-items: baseline; justify-content: space-between; gap: 12px; min-width: 0;
}
.dsh-redo-panel-stack + .dsh-redo-panel-error,
.dsh-redo-panel-inline + .dsh-redo-panel-error,
.dsh-redo-recovery + .dsh-redo-panel-error,
.dsh-redo-panel-stack + .dsh-redo-panel-result,
.dsh-redo-panel-inline + .dsh-redo-panel-result,
.dsh-redo-recovery + .dsh-redo-panel-result { margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2)); }
.dsh-redo-panel-error { color: var(--dsw-alias-state-error-primary); }
.dsh-redo-panel-result { color: var(--dsw-alias-label-secondary); }
.dsh-redo-panel-status-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.dsh-redo-panel-result .dsh-redo-panel-text { margin: 0; font-weight: 400; color: var(--dsw-alias-label-secondary); }
.dsh-redo-panel-detail { margin: 2px 0 0; color: var(--dsw-alias-label-tertiary); }
`
