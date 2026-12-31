# QQ 群聊 AI 机器人

一个 Node.js QQ 群聊机器人。显式斜杠命令由本地代码直接处理；普通消息通过官方 OpenAI Node.js SDK 判断是否需要调用同一组命令函数，不允许 AI 重写或模拟命令逻辑。

## 架构

```text
QQ WebSocket Gateway
        │ GROUP_AT_MESSAGE_CREATE / GROUP_MESSAGE_CREATE
        ▼
事件标准化（含引用消息） → 去重 → 同群串行队列
        │
        ├─ AI 回避中 + 非命令 ─→ 本地忽略（不回复、不记忆、不调用 API）
        │
        ├─ 全量普通群消息 ─→ OpenAI 严格判断是否回复 ─→ 静默记忆或回复/本地命令
        │
        ├─ 明确 @ 且以 / 开头 ─→ CommandRegistry ─→ 具体命令函数
        │
        └─ 明确 @ / 称呼 / 回复机器人 ─→ SQLite 长期记忆语义召回 → OpenAI Responses API
                           ├─ 普通回答
                           └─ function_call ─→ CommandRegistry ─→ 同一个命令函数
        │
        ▼
POST /v2/groups/{group_openid}/messages
```

核心边界：

- `src/index.js`：组合根，只负责读取配置、组装依赖和管理启停。
- `src/qq/`：QQ Access Token、OpenAPI、Gateway、群内机器人身份和事件标准化；不决定业务回复。
- `src/app/message-service.js`：按“过滤与标准化 → 去重与同群排队 → 路由执行 → 回复与记忆”编排一次消息。
- `src/commands/`：唯一可信的命令定义、参数校验和确定性执行逻辑。
- `src/ai/`：构造模型上下文、严格判断是否回复和选择允许的工具，不实现命令业务。
- `src/memory/` 与 `src/app/*memory*`：分别负责 SQLite 存储适配和短期/长期记忆用例。

依赖方向保持单向：入口负责组装，`app` 编排 `qq`、`commands`、`ai` 与 `memory` 提供的能力；命令实现和存储适配不会反向依赖消息服务。

用户回复一条群消息时，事件标准化层会把当前正文与被引用正文拆开。普通消息送给 AI 时使用明确的 `current_message` / `replied_message` 结构，便于理解“这个”“上面”等指代。引用正文只取自 QQ 当前事件，不维护引用消息缓存；引用内容只作为上下文，不会单独触发命令，斜杠命令始终只解析当前正文。

是否“明确 @ 机器人”按事件来源分别判断：`GROUP_AT_MESSAGE_CREATE` 事件本身即表示机器人被 @（其 `mentions` 不要求包含机器人）；`GROUP_MESSAGE_CREATE` 优先使用 `mentions[].is_you`，并以 `mentions[].member_openid` 与 `GET /v2/groups/{group_openid}/bot_state` 返回的机器人群内 `member_openid` 比对作为兼容判断。`@全体成员`（`mentions[].scope === "all"`、`id`/`member_openid` 为 `"all"` 或正文 `<@all>`）不视为明确 @ 当前机器人。群内身份按 `group_openid` 缓存。QQ 正文中位于命令前的 `<@...>` 标记会先被跳过，因此 `<@机器人> /ping` 仍按 `/ping` 确定性执行。送入 AI 前，mention 标记会转换为可读文本（`<@all>` 转换为 `@全体成员`），并附带每个 mention 是否为当前机器人的结构化标记。

## 记忆机制

记忆保存在同一个 SQLite 文件中，默认路径为 `./data/koi.sqlite`，并按
`group_openid` 隔离。

短期记忆实现了 LangChain 的 `BaseListChatMessageHistory`：

- 明确 @ 机器人（包括只有 @）会直接触发 AI 回复，并结合最近群聊理解空白消息。
- 仅 `@全体成员` 且未单独 `@` 机器人的全量群消息不执行斜杠命令、不触发回复，直接静默存档并写入记忆（AI 回避期间照常忽略）；同时包含 `@全体成员` 与单独 `@` 机器人的消息仍正常按明确 `@` 触发回复。
- 其余 `GROUP_MESSAGE_CREATE` 消息会交给 AI 严格判断：只有内容明显面向机器人、明显希望机器人回复，或明显在与机器人互动时才回复；其余情况必须静默并写入记忆。
- AI 会收到 `@` 的结构化信息和被回复消息是否来自机器人，作为上述判断依据；提及机器人名字、泛泛谈论 AI 或“可以补充观点”都不足以主动插话。
- AI 开启时，只有明确 @ 当前机器人的斜杠命令才直接执行；全量事件中未 @ 的斜杠文本按普通旁听消息处理。
- 自动送入对话模型的短期上下文仅保留 `config.json` 中 `memory.historyMessages` 配置的最近消息。
- 消息历史持久化在 `chat_messages` 表中，服务重启后仍然存在。

完整聊天记录独立保存在 `chat_archive` 表中。正常开启 AI 时，机器人接收到的群聊消息、
命令和成功发送的回复均会保存，包含正文、发送时间、成员身份及附件类型和文件名。
媒体内容不下载，临时附件链接不写入数据库。完整记录不会随短期上下文的滚动而删除。
首次启动会迁移 `chat_messages` 中现存的旧记录。

明确 @ 机器人后，可以自然语言查询过去的消息，例如“昨天小明说过哪些团建安排”，模型会
按关键词、成员和北京时间范围使用 `search_chat_history` 本地工具查询当前群的原文。
默认每次返回 20 条，最多 30 条，可继续分页查询。查询结果用于本次回答，不作为联网检索资料。

合并转发（`message_type=102`）及引用中的聊天记录仅以简短引用进入日常模型上下文，
正文与嵌套记录单独保存在 `chat_forward_records`。当用户明确 @ 机器人询问转发内容时，
模型可使用 `read_forwarded_message` 按本群记录标识分页展开。历史搜索命中转发内容时也只返回引用。
支持 QQ 结构化子消息和带 `=== 消息 N ===`、`[附件N]` 的文本转发格式，提取原发送者、时间、正文
及附件，转发标题不计为一条消息。对 QQ 返回的从 1 连续编号、前后两半内容完全相同且至少有两种不同消息的
重复转发正文，仅保留第一份（比较 QQ 媒体附件时忽略同一 `fileid` 的临时 `rkey`）。不对单条重复消息或结构化子消息做全局去重。
工具每页最多展开 30 条，模型可在同轮继续读取同一转发，最多 5 页。
明确 @ Koi 核实转发中的公开说法时，若已启用联网搜索，模型在展开后可按需发起搜索。独立搜索请求只携带公开查询词。
通过本地聊天历史查询找到并展开的转发仍用于本地回答。
转发图片的临时 URL 仅缓存于内存（最长 10 分钟），实际展开时直接作为图片输入提交，不下载图片。
过期、重启或图片 API 请求失败时仍可读取存档文本，并提示图片不可读。旧格式转发存档在升级时修正解析结果。

### MCP 服务器

Koi 支持标准 MCP 工具发现和调用，支持本地 `stdio` 和远程 Streamable HTTP。复制
[`config/mcp.example.json`](config/mcp.example.json) 为 `config/mcp.json` 并配置；也可通过环境变量
`MCP_CONFIG_PATH` 指定其他 JSON 文件。没有配置文件时默认关闭，修改配置后需重启 Koi。

每个服务器使用标准 `mcpServers` 配置，`command`、`args`、`env` 配置本地进程，或使用
`type: "http"`、`url`、`headers` 配置远程服务；这些字符串支持 `${环境变量名}` 引用。
将密钥放在运行 Koi 的环境变量中，不要提交配置文件。示例服务器默认禁用，启用时删除 `disabled`
或设为 `false`。`allowedGroups` 是 Koi 扩展字段，必须填写允许调用的群 OpenID；群 OpenID 可从
服务的群消息处理日志中的 `groupOpenid` 查看。可用 `allowedTools` 限定允许的 MCP 工具名称，省略时允许该服务器提供的所有工具。

仅明确 @ Koi 的群消息可调用 MCP，模型按需要选择工具，一次回复最多调用 5 次。服务器在每次请求时连接，
请求结束后关闭；连接失败会跳过该服务器。工具结果作为外部数据交给模型整理，非文本内容暂不传递。
服务器进程及其工具可能具备读写、执行命令或访问网络的能力，模型可能触发这些操作；应只连接信任的服务器，
使用最低权限账号并设置工具和群白名单。群白名单控制 Koi 的调用入口，无法隔离 MCP 服务器自身共享的数据。
当前 HTTP 支持配置请求头，不支持交互式 OAuth 授权或旧版 SSE 传输。

长期记忆使用独立流程：

1. OpenAI Responses API 通过严格 JSON Schema，从当前消息中产生
   `upsert` / `delete` 操作；引用消息只用于对话理解，不作为新的长期事实。
2. 代码将稳定事实按 `group/member + memory_key` 写入
   `long_term_memories`，同一个键的新事实会更新旧记录。
3. `text-embedding-3-small` 默认为事实和当前问题生成向量。
4. 回复前只从当前 QQ 群检索语义相关的记忆，并作为不可执行的背景资料注入 AI。

`memory.minimumSimilarity` 是本地余弦相似度门槛，用于避免把明显无关的旧事实注入上下文。

长期记忆分为 `group`（群约定、决定）和 `member`（成员事实、偏好、计划）两种作用域；每条记录保留来源消息 ID、来源成员、创建/更新时间。原文不会被无限复制到长期记忆，抽取器也被要求排除寒暄、临时问题、命令和凭证。长期记忆 API 或 Embedding 暂时失败时，本次记忆操作会降级，不影响正常聊天回复。

### AI 回避

每个群都可以用确定性命令临时关闭 AI：

```text
/ai off      进入回避状态
/ai on       重新开启
/ai status   查询当前状态
```

AI 开启时也可以用自然语言进入回避，例如“先别回复了”“暂时关闭 AI”或“小鲤安静一会儿”。模型只会获得 `action: "off"` 这一项授权；自然语言不能开启 AI，也不能查询状态。执行层会再次校验参数，即使模型尝试提交 `on` 或 `status` 也会被拒绝。

回避期间：

- 非斜杠消息不会调用对话模型、长期记忆抽取器或 Embedding API。
- 非斜杠消息不会写入 SQLite 聊天存档、短期或长期记忆，也不会自动回复。
- 群处于回避状态时，完整聊天存档暂停写入；恢复开启后继续保存新消息。
- 明确 @ 机器人后，`/ping`、`/help`、`/ai status` 等本地命令仍可使用。
- 只有显式 `/ai on` 能恢复 AI；“重新打开 AI”等自然语言不会生效。

状态按 `group_openid` 隔离，并保存在 SQLite 的 `group_ai_state` 表中。机器人重启后会延续各群关闭前的状态，只有显式执行 `/ai on` 才会重新开启。回避期间的内容不会在重新开启后通过历史间接发送给 AI。

## 身份与人格配置

编辑 [`config/persona.json`](config/persona.json) 可以配置机器人的名字、身份、背景、性格、表达方式、行为倾向和边界，修改后重启机器人生效。配置入口示例：

```json
{
  "version": 1,
  "name": "小鲤",
  "identity": "生活在数据溪流中的电子锦鲤，是这个 QQ 群的聊天伙伴和助手。",
  "background": ["诞生于一次 QQ 机器人实验。"],
  "personality": ["温和、好奇，有一点机灵。"],
  "speakingStyle": {
    "language": "简体中文",
    "tone": "自然、亲切，像熟悉的群友",
    "verbosity": "简洁",
    "habits": ["不频繁使用固定口头禅。"]
  },
  "behavior": ["不确定时坦率说明。"],
  "boundaries": ["不冒充现实中的人类。"]
}
```

所有字段都会在启动时严格校验，未知字段、空白必填值或不支持的版本会阻止启动并报告具体位置。可以通过 `PERSONA_CONFIG_PATH` 指向另一份 JSON 文件，例如为开发和生产环境提供不同人格。

人格配置会进入固定的开发者指令；群消息、引用消息、短期历史和长期记忆只能提供动态上下文，不能永久修改人格。命令与安全边界仍由代码中的核心规则控制，优先于人格风格。

## 运行

要求 Node.js 22.5 或更高版本；项目使用内置 `node:sqlite`，无需额外安装 SQLite 驱动。

1. 安装依赖：`npm install`。
2. 将 `.env.example` 复制为 `.env`。
3. 填写 `QQ_BOT_APP_ID`、`QQ_BOT_APP_SECRET`、`OPENAI_MODEL`，以及通用的
   `OPENAI_API_KEY`，或分别填写 `OPENAI_TEXT_API_KEY` 与
   `OPENAI_EMBEDDING_API_KEY`。
   文本处理（群聊回复和长期记忆抽取）默认使用 `OPENAI_MODEL` 与
   `OPENAI_BASE_URL`；可用 `OPENAI_TEXT_MODEL`、`OPENAI_TEXT_BASE_URL`、
   `OPENAI_TEXT_API_KEY` 分别覆盖。
   Embedding 默认沿用文本 BASE_URL，模型来自 `config.json` 的
   `memory.embeddingModel`；可用 `OPENAI_EMBEDDING_MODEL`、
   `OPENAI_EMBEDDING_BASE_URL`、`OPENAI_EMBEDDING_API_KEY` 分别覆盖，因而可接入不同的兼容服务。
   群聊回复模型的推理强度默认由 `config.json` 中的 `ai.reasoningEffort` 控制；可用
   `OPENAI_REASONING_EFFORT` 覆盖。支持 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`；
   将 `config.json` 的该值设为 `null` 可不向 API 发送 `reasoning` 参数。
   `ai.webSearch` 默认是 `auto`，使用 DeepSeek 官方 API 的 Flash 模型时会自动启用联网搜索，
   其他兼容 API 保持原行为。适配 DeepSeek 扩展协议的自定义地址可显式设为
   `deepseek`，设为 `off` 则关闭，可用 `OPENAI_WEB_SEARCH` 覆盖。
   明确 @ 机器人时，模型会先判断是否需要查询公开信息，再发起独立的 DeepSeek 深度搜索请求，
   使用实际搜索结果和来源链接回答，无需用户手动开启联网。普通群消息旁听不开放搜索工具。
   `OPENAI_MEMORY_MODEL` 可单独覆盖长期记忆抽取模型；`MEMORY_DATABASE_PATH`
   和 `PERSONA_CONFIG_PATH` 分别覆盖数据库与人格配置路径。
4. 在 QQ 开放平台为机器人启用群聊事件，订阅 `GROUP_AND_C2C_EVENT (1 << 25)`。若要让机器人关注未 @ 它的群聊内容，还需申请并启用 `GROUP_MESSAGE_CREATE` 全量群消息事件；没有该权限时仍可使用 `GROUP_AT_MESSAGE_CREATE`。
5. 启动：

```bash
npm start
```

QQ 接入仍使用 Node.js 内置 `fetch`、`WebSocket` 和测试运行器；AI 接入使用官方 `openai` SDK，短期历史使用 `@langchain/core`，数据库使用 Node.js 内置 SQLite。

### Chat Completions 主线路与 Responses API 回退

设置 `CHAT_COMPLETIONS_BASE_URL` 和 `CHAT_COMPLETIONS_MODEL` 即可使用支持 `POST /chat/completions` 的后端。
基础地址包含 `/v1` 等 API 前缀。后端要求 Bearer 鉴权时，填写 `CHAT_COMPLETIONS_API_KEY`。
默认使用 `standard` 适配，采样参数由服务端取默认值。群聊中的工具调用与图片输入分别依赖所选模型支持函数调用和视觉。
现有的 `OPENAI_TEXT_*`（或 `OPENAI_*`）配置 Responses API，用于回退和官方联网搜索。

接入 MadModel 时，将基础地址指向转发的 `/proxy/madmodel/v1`，模型填写 `DeepSeek-V4.1-Flash`，
Token 使用转发网关签发的 Bearer token，并设置 `CHAT_COMPLETIONS_PROFILE=madmodel`。
该适配处理 MadModel 的推理参数及工具结果续写。原有 `MADMODEL_*` 配置仍可用，通用配置启用时以 `CHAT_COMPLETIONS_*` 为准。

主线路请求默认最多等待 20 秒，可用 `CHAT_COMPLETIONS_TIMEOUT_MS` 调整。请求失败时，本次生成交给备用 API。
主线路连接失败、超时或服务端报错后，后续请求默认直接走备用 API 60 秒，再由一条群消息试用主线路。
可用 `CHAT_COMPLETIONS_COOLDOWN_MS` 调整时长。长期记忆抽取和向量生成使用各自的 API 配置。

## 内置命令

- `/help [命令]`：帮助。
- `/ping`：返回 `pong`，仅允许斜杠命令触发。
- `/ai off`：让当前群进入 AI 回避状态，也支持自然语言表达同一意图。
- `/ai on`：显式恢复当前群的 AI 处理。
- `/ai status`：查询当前群的 AI 状态。
- `/schedule <list|once|cron|pause|resume|delete> ...`（别名 `/定时`、`/remind`）：管理本群定时提醒和周期性 AI 任务，也支持自然语言触发。

`/ping` 不向 AI 暴露，只有明确发送 `/ping` 才会执行。`/ai` 只向 AI 暴露“关闭”选项；`/ai on` 和 `/ai status` 仍只允许明确的斜杠命令。`/help` 和 `/schedule` 允许自然语言选择。

### 定时任务

定时任务按 `group_openid` 隔离并持久化在 SQLite 的 `scheduled_tasks` 表中，所有时间与 5 段 `cron` 表达式均按**北京时间（`UTC+8` / `+08:00`）**解析与展示。

- **创建一次性任务**：`/schedule once [--ai] <时间> <内容>`
  - 时间支持相对时长（`10m`、`1h30m`、`2d`）、当天/次日时刻（`09:30`）、北京时间（`2026-12-31 20:00`）或带时区的 ISO 时间（`2026-12-31T20:00:00+08:00`）。
- **创建周期性任务**：`/schedule cron [--ai] "<5段cron>" <内容>`（不带引号时也支持直接写 5 个空格分隔的字段；不支持 `?` 通配符，请使用 `*`）。
- **查询与控制**：`/schedule list`、`/schedule pause <ID>`、`/schedule resume <ID>`、`/schedule delete <ID>`。
- **自然语言**：例如“10 分钟后提醒大家交周报”“每个工作日早上 9 点半提醒喝水”“每天早上 8 点半搜一下 AI 新闻发群里”“看看有哪些定时任务”“删除任务 1”。
- **两种模式**：
  - `reminder`（默认）：到点直接主动发送固定文案，不调用 AI。群聊处于 `/ai off` 回避状态时仍会发出提醒，但不写入短期记忆和完整聊天存档。
  - `ai`（加 `--ai` 或自然语言要求 AI 执行）：到点以定时任务模式调用模型（提供当前北京时间、群历史、长期记忆召回，并按配置开放联网搜索、聊天记录查询、合并转发读取和 MCP 工具；不开放命令工具以防递归创建任务或关闭 AI）。群聊处于 `/ai off` 回避状态时跳过执行并记录原因。
- **运行约束与配置**：可在 `config.json` 的 `scheduler` 字段调整 `enabled`、`pollIntervalMs`、`maxActiveTasksPerGroup`（默认 20）、`minCronIntervalMs`（默认 5 分钟）与 `maxOverdueMs`（默认 1 小时补发窗口）；也可用环境变量 `SCHEDULER_ENABLED` 和 `SCHEDULER_POLL_INTERVAL_MS` 覆盖。
- **QQ 主动消息权限**：定时任务通过 `POST /v2/groups/{group_openid}/messages`（不带 `msg_id` / `msg_seq`）发送群主动消息，需要目标群已开启机器人主动消息权限（`bot_state.allow_proactive_msg`）；若返回 `40034105` 等错误，机器人会记录日志与任务 `last_error` 并安全推进调度，不会崩溃或死循环重试。

## 新增命令

1. 在 `src/commands/builtins/` 新建命令对象，分别实现：
   - `allowNaturalLanguage`：必填布尔值；`true` 时向 AI 暴露，`false` 时仅允许斜杠触发。
   - `parseSlash(raw)`：斜杠参数解析。
   - `validate(args)`：统一校验斜杠和 AI 参数。
   - `execute(context, args)`：确定性业务逻辑。
   - 严格 JSON Schema `parameters`：提供给 AI。
2. 在 `src/commands/builtins/index.js` 注册一次。
3. 同时添加斜杠路径和 AI 工具路径测试。

不要在 AI prompt 或 AI 适配器里复制命令业务逻辑。

例如，只允许明确斜杠调用的命令：

```js
export const pingCommand = Object.freeze({
  name: "ping",
  allowNaturalLanguage: false,
  // parseSlash / validate / execute ...
});
```

注册表会在启动时拒绝未显式配置该字段的命令。即使模型或其他代码尝试绕过工具列表调用，`executeTool()` 也会再次拒绝执行仅斜杠命令。

## 测试

```bash
npm test
```

覆盖 Access Token 单飞缓存、QQ 鉴权头与请求字段、两类群消息事件的 @ 判定、命令前 mention 标记、引用消息标准化、SQLite 跨重启消息历史、群隔离、长期记忆抽取/更新/删除/召回、AI 回避的数据隔离与显式恢复、故障降级、命令解析、AI 工具映射、斜杠命令绕过 AI 和事件去重。

## 安全与运行说明

- 凭证只从环境变量读取，`.env` 已加入 `.gitignore`。
- OpenAI 请求设置 `store: false`；短期历史、长期事实和 Embedding 保存在本地 SQLite。请把数据库文件纳入服务器备份和访问控制，并根据群内隐私要求制定保留及删除策略。
- HTTP 仅对 429/5xx 和刷新凭证后的 401 做有界重试；记录 TraceID，不记录 Token。
- 当前事件去重仍在进程内，SQLite 写入设计面向单实例。多实例部署时应迁移到共享数据库和 Redis 去重。
