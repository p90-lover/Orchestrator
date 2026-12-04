# 需求文档：Native Orchestrator app plugin

## 功能概述

Make Orchestrator independently updatable in Coding Agent's App Plugins without moving existing chats or interrupting a turn.

## 历史经验与坑

The native engine and the AO fork are separate. Offline hosts must remain usable, and a download is not a running update.

## 术语定义

A native bundle is six CommonJS files, format 1, native host API 1, SQLite schema 2, version, and exact source revision.

## 范围边界

Versioned Orchestrator GitHub release assets, optional Codex question capability, and the Coding Agent plugin manager. No background restart, provider changes, AO cutover, or in-app branch checkout.

## 需求列表

### FR-1: Package the compatible runtime

**优先级:** Must

**用户故事:** A maintainer can publish the tested native runtime separately from the app.

#### 验收标准（EARS）

1. WHEN packaging an exact checked main revision THEN the publisher SHALL produce a deterministic bundle containing exactly the supported source modules and include its SHA-256.
2. IF the host does not display native questions THEN the Codex driver SHALL return an empty answer without waiting for hidden input.

### FR-2: Verify and stage updates by default

**优先级:** Must

**用户故事:** A Coding Agent user can see the runtime and update it without interrupting work.

#### 验收标准（EARS）

1. WHEN Orchestrator has no saved auto-update preference THEN the app SHALL enable auto-update for it only and persist a later opt-out.
2. IF an asset is malformed, incompatible, older, or unverified THEN the app SHALL not activate it or change the loaded runtime.
3. WHEN a compatible verified revision is staged THEN the app SHALL report it separately from the current revision and select it after a normal host restart.

## 非功能需求

Use a bounded allowlisted release and app-owned storage; no plugin layout changes or downloads in the bundled offline path.

## 依赖关系

Node.js 22.13+, Orchestrator GitHub releases, Coding Agent App Plugins and the native Codex adapter.

## 检查清单

- [x] Scope is limited to the separate Orchestrator runtime.
