# qq-bridge-soulkit

把 [soulkit](https://github.com/XingXuan-Sivan/soulkit) 接进 QQ Bridge：人格卡由 soulkit 提供、
唤醒前预取该会话的长期记忆、会话文本按需写回。插件本体很小（`index.mjs` 一个文件 + 一页控制台）。

## 装法

三种任选：

1. **插件市场**：控制台 → 插件 → 市场 → 找到「soulkit 人格与记忆」→ 安装。
2. **zip**：下载本仓 Release 里的 `soulkit-<版本>.zip`，控制台 → 插件 → 插件设置 → 允许安装 →
   回到清单用「通过链接安装」填 zip 直链，或解压到 `plugins/soulkit/`。
3. **本地开发**：`git clone` 到 `plugins/soulkit/`，桥接的文件监听会把改动直接重载。

要求 QQ Bridge ≥ 0.5.0（`apiVersion: 2`）。

## 它做什么

- **人格**：唤醒时用 `GET /api/persona/card` 取当前会话的人格卡（`persona-provider/1`）。
  soulkit 不可用时内核保留旧卡，超过 24 小时回落 `roles/*.md`。
- **记忆**：新消息进来时用 `POST /api/recall` 预取该会话的长期记忆，唤醒时注入提示词块
  `soulkit`（默认最多 1200 字）。
- **写回**：把会话里的用户与助手文本批量 POST `/api/ingest`；默认关闭，关闭时一行都不发。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:3110` | soulkit 地址（只接受 http/https） |
| `world` | `main` | 读哪一条世界线的人格卡 |
| `timeoutMs` | `1200` | 单次读取人格卡的等待上限（200–5000ms） |
| `memory.view` | `self` | 检索视角：`self` 只看会话切面，`full` 查全部 |
| `memory.timeoutMs` | `900` | 单次检索上限（200–5000ms） |
| `memory.maxChars` | `1200` | 注入上限，`0` 表示不注入 |
| `ingest.enabled` | `false` | 是否写回会话文本 |
| `ingest.maxQueue` | `200` | 队列上限（10–2000） |
| `ingest.batchSize` | `40` | 单批条数（1–200） |
| `ingest.flushIntervalMs` | `1500` | 发送间隔（500–60000ms） |
| `ingest.timeoutMs` | `5000` | 单批超时（300–30000ms） |

## 行为

- 人格卡正文开头的「【人格卡：…】」行会被剥掉——桥接自己会注入【当前角色】。
- 记忆检索按会话 15 秒节流；soulkit 慢或停机时保留上一份结果，唤醒不等待它。
- 写回队列存在 `state/plugins/soulkit/ingest.json`，成功才删除；失败下一轮重试。
- 控制台 → 插件 → soulkit → 界面：可看到当前配置、缓存的会话数与写回队列长度。

## 权限与钩子

- 权限：`persona:provide`、`prompt:provide`、`http:request`、`state:store`、`console:page`
- 钩子：`onInbound`、`onAfterSend`、`onShutdown`

## 数据

`state/plugins/soulkit/`：写回队列 `ingest.json`；人格缓存由内核注册表维护
（`persona-cache.json`）。

## 许可

MIT。
