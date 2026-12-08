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
# 方式一（发布 npm 后推荐）
dsh plugin --profile <your-profile> add dsh-hotspot-tracker

# 方式二（直接装 GitHub 源码）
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
   - 深读会按可用材料自动升级：笔记正文/视频文案 → B站 AI 字幕 → **本机语音识别（离线免费）** → linkdigest（可选付费）

## 两种沉淀模式（重要）

插件对「写到哪里」有两种语义，装之前先想清楚是哪种：

| 模式 | 怎么做 | 结果 |
| --- | --- | --- |
| **单人用** | `baseToken` / `baseTableId` 留空 | 首次同步时**自动建一张自己的表**（名字「<主题> · 内容库」），owner 是你的账号 |
| **多人共用** | 填别人的（或团队的）`baseToken` + `baseTableId` | 直接写进**那一张表**，所有人的数据合并靠 `平台:内容ID` 去重 |

**注意：自动建表不会并入任何已有的表。** 想共用一份沉淀，必须显式填 token，而且表主得先把对方加成协作者（可编辑）。

共用配置示例（`cordis.patch.yml` 里对应条目的 `config`）：

```yaml
- id: hotspot-tracker
  name: 'dsh-hotspot-tracker'
  config:
    baseToken: NcElb3DmdazUAtsSUhxc2A0Bnxg
    baseTableId: tblqLkFngrZ6qf9k
```

去重规则：同一内容只写一次，**已存在的行不会被更新**（指标是首次发现时的快照）。

## 排错

| 症状 | 原因 | 处理 |
| --- | --- | --- |
| 工具报「找不到 MediaCrawler」 | GUI 启动时工作目录不是项目目录，`./MediaCrawler` 探测不到 | 设 `crawlerDir` 配置或 `MEDIACRAWLER_DIR` 环境变量 |
| 写入多维表格失败 / 字段不存在 | 表是早版本建的，缺新列 | 用插件自动建表，或手工补「内容」等新列 |
| 抓取 0 条、面板显示「可能是平台限流」 | 抖音连续搜 5-6 词后会频控 | 等 5 分钟（插件会自动重试一次），或减少单轮词数 |
| lark-cli 报 need_user_authorization | 用户 token 过期（约 2 小时） | `lark-cli auth login` 重新授权 |

## Agent 工具

`hotspot_topic`、`hotspot_trend`、`hotspot_scan`、`hotspot_status`、`hotspot_insight`、`hotspot_deep`、`hotspot_sync`、`hotspot_diag`

## 已知限制

- 抓取依赖本机 Python 环境与 Chrome；插件只编排，不内置采集器
- 小红书 / B站 需要登录态；未登录时该平台会停在扫码等待并超时
- 小红书短视频、抖音视频若没有文案，会走**本机语音识别**（DSH 自带 SenseVoice，离线免费）逐段转写后出拆解卡；转写按 20 秒切片，默认最多转 30 分钟（`sttMaxSeconds`，设 0 为不限）；超过上限会在材料来源里标注「后半段未转」，不会静默丢弃
- 数据只在每轮结束时刷新，不做逐条推送
- 指标是「首次发现时」快照，不做回刷

## 许可

插件代码 **MIT**，见仓库根目录 `LICENSE`。

插件代码 MIT。但它依赖的 MediaCrawler 是「非商用学习许可」，**整体不可用于商业用途**；接入自建应用（bot）与共享时请自行确认平台条款。
