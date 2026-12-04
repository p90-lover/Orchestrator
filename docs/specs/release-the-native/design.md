# 设计文档：Native Orchestrator app plugin

## 概述

Reuse the built-in native engine when no verified download is usable. Keep one selected engine distribution for the lifetime of the app host.

## 技术方案

### 架构设计

GitHub packages the tested public repository into a JSON release asset, not an installer. Coding Agent accepts only the fixed repository, compatible channel, known modules, size, GitHub digest and matching release source. No user or chat data goes into a release check.

### 数据模型

The bundle carries format, host API, store schema, version, commit and a map of exact file names to UTF-8 source. The host stores a candidate with its verified byte digest in a private app folder. All source files are checked before the candidate can be selected. AO and stored chat state are not moved.

### API 设计

| Operation | Input | Result | Requirement |
|---|---|---|---|
| Package | Git HEAD and output folder | compatible plugin assets | FR-1 |
| Stage | published release candidate | staged version, pending normal restart | FR-2 |
| Resolve runtime | local verified candidate | pinned runtime or bundled fallback | FR-2 |

## 文件结构

Orchestrator owns the package builder, release workflow, tests and plugin guide; Coding Agent owns installation, launch-time selection, UI metadata and preference.

## 设计决策

Leave release promotion to existing GitHub review and test gates. No downloaded runtime can migrate the host's store beyond schema 2. A host that cannot show a native question explicitly disables that capability at driver construction.

## 测试策略

Use fake protocol peers for questions, deterministic packaging, fake GitHub responses for verification, isolated app directories for restart and opt-out tests, and the existing Coding Agent integration test for engine routing.

## 风险评估

New code can run only from the named publisher's matching verified artifacts. Activation is deferred to a normal restart. The user's AO data and provider choices remain unchanged.

## 检查清单

- [x] Release source, runtime activation and opt-out are independent.
