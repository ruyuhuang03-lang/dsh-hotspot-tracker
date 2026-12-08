# 热点追踪器（Hotspot Tracker）

给 DeepSeek Harness 用的**主题热点追踪**插件：输入任意主题 → AI 自动生成搜索关键词 → 抓取小红书 / 抖音 / B站 → 按互动量排行 → 去重写入共享多维表格 → 逐条做内容级拆解。

不是只服务某个垂直领域：主题、关键词、平台、沉淀位置都可配置。

## 它做什么

| 能力 | 说明 |
| --- | --- |
| 主题 → 关键词 | 只填主题，模型展开成 8-10 个可搜索词（核心词 / 做法词 / 工具名 / 长尾痛点），自动写进采集器配置 |
| 三平台抓取 | 小红书、抖音、B站；抖音可匿名搜，小红书与 B站需要登录态 |
| 筛选 | 平台 / 时间窗（7、30 天、不限）/ 最低点赞 |
| 去重沉淀 | 写入飞书多维表格，去重键 `平台:内容ID`，只补新内容，多人跑不会重复 |
| 内容拆解 | 每条出「钩子 / 结构 / 起量原因 / 可复用做法 / 差异化角度」 |
| 内容级深读 | 小红书用笔记正文、抖音用视频文案、B站用免费 AI 字幕；都没有时回落到 linkdigest（可选付费） |
| 成本可见 | 每轮模型 token 与人民币估算 |

## 前置依赖

1. **DeepSeek Harness**（本插件是 DSH bundle）
2. **MediaCrawler**（采集器，独立安装）：`git clone https://github.com/NanmiCoder/MediaCrawler`，用 `uv sync` 建好 venv
   - 注意它的许可是**非商用学习许可**，本插件因此也只能用于学习/研究/内部使用
3. **lark-cli**（写多维表格用）：`npm i -g lark-cli` 并 `lark-cli auth login`
4. **Google Chrome**（B站字幕取登录态用；也用于 MediaCrawler 的 CDP 模式）

## 安装

```bash
dsh plugin --profile <your-profile> add github:ruyuhuang03-lang/dsh-hotspot-tracker
```

装完在插件配置里填（或留空自动探测）：

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `crawlerDir` | 自动探测 | MediaCrawler 目录；探测顺序：配置 > `$MEDIACRAWLER_DIR` > `~/MediaCrawler` > `./MediaCrawler` |
| `larkCli` | 自动探测 | 找不到时按 `$LARK_CLI_PATH` → `~/.npm-global/bin/lark-cli` → PATH 顺序找 |
| `baseToken` / `baseTableId` | 空 | 留空则**首次同步自动建表** |
| `chromePath` | 按系统探测 | macOS/Windows/Linux 常见路径 |
| `linkdigestKey` | 空 | 可选；不填时小红书/抖音/B站靠本地正文与字幕，够用 |
| `platforms` | `["xhs","dy","bili"]` | 要抓的平台 |
| `priceInputPerM` / `priceOutputPerM` | 2 / 8 | 人民币每百万 token，默认是估算口径 |

## 首跑流程

1. 面板输入主题 → 点「生成关键词」
2. 点「立即抓取」（三平台约 10-20 分钟）
3. 跑完自动去重写入多维表格，面板显示本轮 token 与花费
4. 每条内容点「解读」（文案级，秒出）或「深读」（内容级）

## Agent 工具

`hotspot_topic`、`hotspot_trend`、`hotspot_scan`、`hotspot_status`、`hotspot_insight`、`hotspot_deep`、`hotspot_sync`、`hotspot_diag`

## 已知限制

- 抓取依赖本机 Python 环境与 Chrome；插件只编排，不内置采集器
- 小红书 / B站 需要登录态；未登录时该平台会停在扫码等待并超时
- 小红书短视频、抖音视频若没有文案，**没有免费的口播级转写**，需 linkdigest（$0.02/credit）或本地 whisper
- 数据只在每轮结束时刷新，不做逐条推送
- 指标是「首次发现时」快照，不做回刷

## 许可

插件代码 MIT。但它依赖的 MediaCrawler 是「非商用学习许可」，**整体不可用于商业用途**；接入自建应用（bot）与共享时请自行确认平台条款。
