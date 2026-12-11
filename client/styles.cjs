'use strict';

// The picker uses the host theme for ink, surfaces, focus and elevation.
const css = `
.ibr-icon { display: inline-block; flex: none; }
.ibr-warn { color: var(--dsw-alias-state-warn-primary); }
.ibr-sr {
  position: absolute !important; width: 1px; height: 1px; margin: -1px; padding: 0;
  overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}

.ibr-button.ibr-button {
  box-sizing: border-box; display: inline-flex; align-items: center; gap: 6px;
  min-width: 0; max-width: 300px; height: 28px; padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px;
  font: inherit; font-size: 12px; line-height: 18px; cursor: pointer;
  color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2);
}
.ibr-button.ibr-button:disabled { cursor: default; opacity: .6; }
.ibr-button-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ibr-button .ibr-button-chevron { opacity: .7; }
.ibr-button[data-kind=pair] > .ibr-icon:first-child { color: var(--dsw-alias-state-business-primary); }
.ibr-button[data-warning] .ibr-button-text { color: var(--dsw-alias-label-primary); }
@media (max-width: 560px) {
  .ibr-button.ibr-button { padding: 0 8px; gap: 4px; }
  .ibr-button-text { display: none; }
}

.ibr-dialog.ibr-dialog {
  --ibr-ink: var(--dsw-alias-label-primary);
  --ibr-secondary: var(--dsw-alias-label-secondary);
  --ibr-muted: var(--dsw-alias-label-tertiary);
  --ibr-accent: var(--dsw-alias-state-business-primary);
  --ibr-line: var(--dsw-alias-border-l2);
  --ibr-surface: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 85%, var(--dsw-alias-bg-base));
  --ibr-panel: color-mix(in srgb, var(--ibr-surface) 65%, var(--dsw-alias-bg-layer-1));
  --ibr-well: color-mix(in srgb, var(--ibr-surface) 65%, var(--dsw-alias-bg-base));
  --ibr-selected: color-mix(in srgb, var(--ibr-surface) 89%, var(--ibr-accent));
  --ibr-selection-line: color-mix(in srgb, var(--ibr-line), var(--ibr-accent) 46%);
  width: min(1056px, 100%); height: min(744px, 100%); gap: 18px;
  border: 1px solid var(--ibr-line);
  background:
    radial-gradient(80% 130% at 0 0, color-mix(in srgb, var(--ibr-surface) 94%, var(--ibr-accent)), transparent 65%),
    linear-gradient(160deg, var(--ibr-surface), var(--ibr-well)) var(--dsw-alias-bg-base);
}
.ibr-dialog .ibr-content {
  flex: 1 1 auto; min-height: 0; min-width: 0;
}
.ibr-dialog .ibr-content > :first-child h2 {
  font-size: 22px; font-weight: 650; letter-spacing: -.025em; line-height: 28px;
}
.ibr-dialog .ibr-content > :last-child { flex: 1 1 auto; min-height: 0; }
.ibr-busy-note { display: block; margin-top: 4px; color: var(--ibr-secondary); }
.ibr-body {
  display: grid; grid-template-columns: minmax(230px, 300px) minmax(0, 1fr);
  flex: 1 1 auto; gap: 25px; min-height: 0;
  font-size: 14px; line-height: 20px; color: var(--ibr-ink);
}
.ibr-body :is(.ibr-card, .ibr-effort-select, .ibr-filter, .ibr-reload, .ibr-pair-help summary):focus-visible {
  outline: 2px solid var(--ibr-accent); outline-offset: 3px;
}

.ibr-pair {
  display: flex; flex-direction: column; gap: 10px; min-height: 0;
  overflow-y: auto; margin: -5px; padding: 5px;
}
.ibr-slot-list { display: flex; flex: none; flex-direction: column; gap: 9px; min-width: 0; }
.ibr-slot-card {
  position: relative; flex: none; min-width: 0;
  border: 1px solid var(--ibr-line); border-radius: 15px;
  background: var(--ibr-panel);
}
.ibr-slot-card[data-active] {
  border-color: var(--ibr-selection-line); background: var(--ibr-selected);
}
.ibr-slot-card[data-active]::before {
  content: ''; position: absolute; inset: 14px auto 14px -1px;
  width: 3px; border-radius: 3px; background: var(--ibr-accent); pointer-events: none;
}
.ibr-card {
  box-sizing: border-box; display: flex; flex-direction: column; align-items: flex-start;
  gap: 3px; min-width: 0; padding: 12px 14px; border-radius: 14px; cursor: pointer;
}
.ibr-dialog .ibr-card:focus-visible { outline-offset: -3px; }
.ibr-card[aria-disabled=true] { cursor: default; }
.ibr-card[aria-disabled=true] .ibr-card-label { color: var(--ibr-muted); }
.ibr-card-head {
  display: flex; align-items: center; justify-content: space-between;
  align-self: stretch; gap: 8px; min-height: 17px;
}
.ibr-card-label {
  font-size: 11px; line-height: 16px; font-weight: 650; letter-spacing: .075em;
  text-transform: uppercase; color: var(--ibr-secondary);
}
.ibr-slot-card[data-active] .ibr-card-label { color: var(--ibr-ink); }
.ibr-card-title {
  display: flex; align-items: center; gap: 6px; min-width: 0;
  font-size: 15px; line-height: 21px; font-weight: 600; letter-spacing: -.012em; overflow-wrap: anywhere;
}
.ibr-card[data-status=empty] .ibr-card-title,
.ibr-card[data-status=waiting] .ibr-card-title,
.ibr-card[data-status=loading] .ibr-card-title,
.ibr-card[data-status=unavailable] .ibr-card-title { color: var(--ibr-secondary); }
.ibr-card-facts, .ibr-card-hint, .ibr-card-route, .ibr-card-target, .ibr-card-warning {
  max-width: 100%; font-size: 12px; line-height: 17px; color: var(--ibr-secondary); overflow-wrap: anywhere;
}
.ibr-card-detail { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.ibr-card-route {
  color: var(--ibr-muted); font: 11px/16px var(--ds-font-family-code, ui-monospace, monospace);
}
.ibr-card-warning { color: var(--dsw-alias-state-error-primary); }
.ibr-delegates { align-self: center; font-size: 11px; line-height: 15px; color: var(--ibr-muted); }

.ibr-effort {
  display: grid; grid-template-columns: auto minmax(0, 1fr);
  align-items: center; gap: 6px 10px; min-width: 0; margin: 0 14px; padding: 8px 0 10px;
  border-top: 1px solid var(--ibr-line);
}
.ibr-effort-label { font-size: 12px; line-height: 18px; font-weight: 550; color: var(--ibr-secondary); }
.ibr-effort-select {
  box-sizing: border-box; display: block; width: 100%; min-width: 0; min-height: 34px;
  padding: 0 8px; border: 1px solid var(--ibr-line); border-radius: 8px;
  color: var(--ibr-ink); background: var(--ibr-well); font: inherit; font-size: 13px; cursor: pointer;
}
body[data-ds-dark-theme] .ibr-effort-select { color-scheme: dark; }
.ibr-effort-select:disabled { cursor: default; opacity: .7; }
.ibr-effort-warning, .ibr-effort-hint {
  grid-column: 1 / -1; margin: 0; font-size: 12px; line-height: 17px; overflow-wrap: anywhere;
}
.ibr-effort-hint { color: var(--ibr-secondary); }
.ibr-effort-warning { display: flex; gap: 6px; color: var(--dsw-alias-state-error-primary); }
.ibr-effort-warning .ibr-icon { margin-top: 1px; }
.ibr-pair-help, .ibr-explain {
  flex: none; font-size: 12px; line-height: 18px; color: var(--ibr-secondary);
}
.ibr-pair-help summary, .ibr-explain summary {
  padding: 3px 4px; border-radius: 5px; color: var(--ibr-secondary); cursor: pointer;
}
.ibr-pair-help p, .ibr-explain p { margin: 5px 4px; }

.ibr-pair-tabs { display: contents; }
.ibr-tabs [role=tab] { height: auto; min-height: 42px; padding: 5px 8px; min-width: 0; }
.ibr-tab { display: flex; flex-direction: column; align-items: center; min-width: 0; max-width: 100%; line-height: 16px; }
.ibr-tab-label { font-size: 10px; letter-spacing: .06em; text-transform: uppercase; }
.ibr-tab-title {
  max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px;
}
.ibr-current {
  display: flex; flex-direction: column; gap: 3px; min-width: 0;
  padding: 10px 12px; border: 1px solid var(--ibr-line); border-radius: 12px; background: var(--ibr-panel);
}
.ibr-current:empty { display: none; }
.ibr-current-main { min-width: 0; }
.ibr-current-main > :first-child.ibr-tag-end { float: right; margin-left: 8px; }
.ibr-current .ibr-effort { margin: 3px 0 0; padding: 8px 0 0; }

.ibr-cand {
  display: flex; position: relative; flex-direction: column; min-width: 0; min-height: 0; gap: 10px;
  padding-left: 24px; border-left: 1px solid var(--ibr-line);
}
.ibr-cand-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex: none; }
.ibr-cand-title { margin: 0; font-size: 16px; line-height: 23px; font-weight: 650; letter-spacing: -.014em; }
.ibr-reload.ibr-reload {
  flex: none; display: inline-grid; place-items: center; min-width: 36px; width: 36px;
  height: 36px; padding: 0; border: 1px solid var(--ibr-line); border-radius: 9px;
  color: var(--ibr-secondary); background: var(--ibr-panel);
}
.ibr-reload.ibr-reload:hover { color: var(--ibr-ink); background: var(--dsw-alias-interactive-bg-hover); }
.ibr-picker-tools { display: flex; flex: none; min-width: 0; flex-direction: column; gap: 8px; }
.ibr-search-wrap { position: relative; min-width: 0; }
.ibr-search.ibr-search {
  display: flex; width: 100%; min-height: 38px; margin: 0; box-sizing: border-box;
  background: var(--ibr-well); border: 1px solid var(--ibr-line); border-radius: 10px;
}
.ibr-search input { padding-right: 36px; }
.ibr-search-shortcut, .ibr-search-clear {
  position: absolute; inset: 50% 7px auto auto; transform: translateY(-50%);
  display: grid; place-items: center; box-sizing: border-box;
  width: 23px; height: 23px; border: 1px solid var(--ibr-line); border-radius: 6px;
  background: var(--ibr-panel); color: var(--ibr-secondary); font-size: 13px;
}
.ibr-search-clear { width: 28px; height: 28px; font: inherit; cursor: pointer; }
.ibr-search-clear:focus-visible { outline: 2px solid var(--ibr-accent); outline-offset: 2px; }
.ibr-search input::placeholder { color: var(--ibr-muted); opacity: 1; }
.ibr-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.ibr-filter {
  display: inline-flex; align-items: center; gap: 5px; min-height: 30px; padding: 3px 9px;
  border: 1px solid transparent; border-radius: 7px; color: var(--ibr-secondary);
  background: transparent; font: inherit; font-size: 12px; font-weight: 550; line-height: 17px; cursor: pointer;
}
.ibr-filter:hover { color: var(--ibr-ink); background: var(--dsw-alias-interactive-bg-hover); }
.ibr-filter[aria-pressed=true] {
  color: var(--ibr-ink); border-color: var(--ibr-selection-line); background: var(--ibr-selected);
}
.ibr-filter-count { font-size: 11px; font-variant-numeric: tabular-nums; color: var(--ibr-muted); }

.ibr-scroll {
  display: flex; flex: 1 1 0; flex-direction: column; gap: 15px; min-height: 0;
  overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; padding: 2px 3px 8px 0;
}
.ibr-scroll > *, .ibr-group > * { flex: none; }
.ibr-group { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.ibr-group-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 18px; }
.ibr-group-title {
  margin: 0; font-size: 11px; line-height: 16px; font-weight: 650; letter-spacing: .07em;
  text-transform: uppercase; color: var(--ibr-secondary);
}
.ibr-group-note {
  display: inline-flex; align-items: center; gap: 5px;
  min-width: 0; color: var(--ibr-secondary); font-size: 11px; line-height: 16px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.ibr-group-hint { margin: 0; font-size: 12px; line-height: 17px; color: var(--ibr-secondary); }
.ibr-empty {
  margin: 0; padding: 12px; border: 1px solid var(--ibr-line); border-radius: 10px;
  background: var(--ibr-well); font-size: 13px; line-height: 19px; color: var(--ibr-secondary);
}
.ibr-rows {
  display: flex; flex-direction: column; min-width: 0; overflow: hidden;
  border: 1px solid var(--ibr-line); border-radius: 11px; background: var(--ibr-panel);
}
.ibr-row {
  display: grid; grid-template-columns: 15px minmax(0, 1fr) auto; align-items: start; gap: 0 10px;
  box-sizing: border-box; min-height: 48px; padding: 8px 11px; cursor: pointer; outline-offset: -2px;
}
.ibr-row + .ibr-row { border-top: 1px solid var(--ibr-line); }
.ibr-row:hover:not([aria-disabled=true]) { background: var(--dsw-alias-interactive-bg-hover); }
.ibr-row[aria-selected=true] { background: var(--ibr-selected); }
.ibr-row:focus-visible { outline: 2px solid var(--ibr-accent); }
.ibr-row[aria-disabled=true] { cursor: default; }
.ibr-row[data-dim] .ibr-row-name { color: var(--ibr-secondary); }
.ibr-radio {
  position: relative; box-sizing: border-box; width: 14px; height: 14px; margin-top: 4px;
  border: 1.5px solid var(--ibr-muted); border-radius: 50%; corner-shape: round;
}
.ibr-row[aria-selected=true] .ibr-radio { border-color: var(--ibr-accent); }
.ibr-row[aria-selected=true] .ibr-radio::after {
  content: ''; position: absolute; inset: 2px; border-radius: 50%; corner-shape: round; background: var(--ibr-accent);
}
.ibr-row-main { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.ibr-row-title {
  display: block; min-width: 0; font-size: 14px; line-height: 20px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.ibr-row-name { font-weight: 580; }
.ibr-row-facts { font-size: 12px; line-height: 17px; color: var(--ibr-secondary); }
.ibr-row-key, .ibr-row-route {
  color: var(--ibr-muted); font: 11px/16px var(--ds-font-family-code, ui-monospace, monospace);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.ibr-row-reason { display: flex; align-items: center; gap: 6px; font-size: 12px; line-height: 18px; }
.ibr-row-tags { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 4px; max-width: 144px; }
.ibr-row-tags > * { display: inline-flex; align-items: center; }
.ibr-row-tags .ibr-dot { margin-right: 4px; }

.ibr-notice {
  display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px;
  padding: 11px; border: 1px solid var(--ibr-line); border-radius: 10px; background: var(--ibr-panel);
}
.ibr-notice .ibr-icon { margin-top: 2px; }
.ibr-notice-text { min-width: 0; }
.ibr-notice-message { margin: 0; font-size: 13px; line-height: 19px; font-weight: 550; overflow-wrap: anywhere; }
.ibr-notice-hint { margin: 3px 0 0; font-size: 12px; line-height: 18px; color: var(--ibr-secondary); }
.ibr-retry { grid-column: 2; justify-self: start; }
.ibr-skeleton, .ibr-skeleton-group { display: flex; flex-direction: column; gap: 7px; }
.ibr-skeleton-row {
  display: block; height: 46px; border-radius: 9px;
  background: var(--dsw-alias-bg-skeleton); animation: ibr-pulse 1.4s ease-in-out infinite;
}
@keyframes ibr-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }

.ibr-footer {
  display: flex; align-items: center; gap: 16px; width: 100%; min-width: 0;
  padding-top: 11px; border-top: 1px solid var(--ibr-line);
}
.ibr-status-line { display: flex; align-items: center; flex-wrap: wrap; gap: 2px 8px; flex: 1 1 auto; min-width: 0; }
.ibr-footer-reload { white-space: nowrap; }
.ibr-status { min-width: 0; font-size: 12px; line-height: 18px; color: var(--ibr-secondary); }
.ibr-status[data-kind=error] { color: var(--dsw-alias-state-error-primary); }
.ibr-footer-buttons { display: flex; flex: none; gap: 8px; }
.ibr-footer-buttons button { min-width: 100px; }

.ibr-body[data-narrow] { display: flex; flex-direction: column; gap: 9px; }
.ibr-body[data-narrow] .ibr-tabs, .ibr-body[data-narrow] .ibr-current { flex: none; }
.ibr-body[data-narrow] .ibr-cand {
  flex: 1 1 0; gap: 6px; margin: 0; padding: 0; border-left: 0;
}
.ibr-body[data-narrow] .ibr-cand-title { font-size: 14px; line-height: 20px; }
.ibr-body[data-narrow] .ibr-picker-tools { gap: 5px; }
.ibr-body[data-narrow] .ibr-filter { gap: 4px; padding: 3px 7px; min-height: 28px; }
.ibr-body[data-narrow] .ibr-scroll { gap: 12px; }
.ibr-body[data-narrow] .ibr-group-head { align-items: flex-start; flex-wrap: wrap; }
.ibr-body[data-narrow] .ibr-row { grid-template-columns: 14px minmax(0, 1fr); padding: 8px 9px; }
.ibr-body[data-narrow] .ibr-row-tags { grid-column: 2; max-width: none; justify-content: flex-start; margin-top: 3px; }
.ibr-body[data-narrow] .ibr-row-tags:empty { display: none; }
.ibr-body[data-narrow] .ibr-row-title,
.ibr-body[data-narrow] .ibr-row-key,
.ibr-body[data-narrow] .ibr-row-route { white-space: normal; overflow-wrap: anywhere; }
@media (max-width: 719px) {
  .ibr-dialog.ibr-dialog { height: min(820px, 100%); gap: 10px; }
  .ibr-dialog .ibr-content > :last-child { padding: 0 16px; margin-top: 8px; }
  .ibr-dialog .ibr-content > :first-child h2 { font-size: 19px; line-height: 24px; }
  .ibr-footer { flex-direction: column; align-items: stretch; gap: 7px; padding-top: 8px; }
  .ibr-footer-buttons { display: grid; grid-template-columns: 1fr 1fr; }
  .ibr-footer-buttons button { min-width: 0; }
}
@media (max-width: 719px) and (max-height: 640px) {
  .ibr-body[data-narrow] { overflow-y: auto; }
  .ibr-body[data-narrow] .ibr-cand { flex: none; }
  .ibr-body[data-narrow] .ibr-scroll { flex: none; overflow: visible; }
}
@media (hover: hover) {
  .ibr-slot-card:not([data-active]):has(.ibr-card:hover:not([aria-disabled=true])) {
    border-color: var(--dsw-alias-border-l4);
  }
  .ibr-button.ibr-button:hover { background: var(--dsw-alias-interactive-bg-hover); }
}
@media (prefers-reduced-motion: reduce) { .ibr-skeleton-row { animation: none; } }
`;

module.exports = { css };
