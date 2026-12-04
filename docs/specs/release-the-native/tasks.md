# 任务清单：Native Orchestrator app plugin

## 概述

Implement and verify independent runtime distribution and safe default auto-update.

## 交付物清单（Scope-lock）

- Orchestrator: one package script, one release workflow, one packaging test, driver boundary regression, package version and documentation.
- Coding Agent: one runtime update service and its focused test; connect it to the existing app-plugins scheduler and native chat loader. No AO or database migration.

## 任务列表

- [ ] 1.1 Package and validate the source-pinned runtime (FR-1). Evidence: `src/native-store-worker.cjs` defines the SQLite schema; `src/codex-driver.cjs` defines the Codex request boundary.
- [ ] 1.2 Allow a host without native input cards to decline questions immediately (FR-1). Evidence: `handleRequest` handles `item/tool/requestUserInput`.
- [ ] 2.1 Add the default-on settings and verified staging (FR-2). Evidence: `desktop-electron/electron/app-plugins.cjs` stores per-item choices.
- [ ] 2.2 Test a new host selection, corrupt artifacts, and the explicit opt-out (FR-2). Evidence: `desktop-electron/electron/orchestrator-chats.cjs` freezes its engine before opening the store.

## 检查点

Package and host compatibility tests use only isolated fixtures. No app release may replace a version whose checks failed.

## 需求覆盖矩阵

| 需求 ID | 设计 | 任务 |
|---|---|---|
| FR-1 | Package and narrow capability | 1.1, 1.2 |
| FR-2 | Stage and pin runtime | 2.1, 2.2 |

## 文件变更清单

Release tools, tests, driver option, host plugin service, host lifecycle wiring and documentation only.

## 检查清单

- [x] No arbitrary plugin loader or migration.
