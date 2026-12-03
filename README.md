# dleq-validator-monitor

Wanchain 主网和测试网的 validator 监控程序。程序用 pm2 常驻运行，把事件推送到 Telegram 群。

| 内容 | 推送时机 | 数据来源 |
|---|---|---|
| 进入 DleqV2 分叉、进入问责分叉 | 进入时立即推送，每个分叉只推一次；进入之前在报告里显示倒计时 | 链上第一个 `epoch ≥ 分叉 epoch` 的块 |
| 问责事件：jail、unjail、evict、jailCapped、evictCapped、evictFailed、breakerSkipped | 立即推送，下一份报告里再汇总一次 | `pos_getAccountabilityEvents(E)`，由节点从 posdb 读取 |
| 主动退出：validator 退出、delegateOut、partner 退出 | 立即推送，同时写进报告 | 质押合约 `0x…da` 的日志（`eth_getLogs`） |
| 链质量（百分比，链上原值为千分比） | 跌到「危险」或更低时告警，恢复后再通知一次 | 区块头 |
| 汇总报告 | 每天一次，北京时间 12:00（`reportTimes`）；程序在那个时间没运行的话，启动后马上补发 | 以上各项，加上 jail 名单、驱逐冷却名单、下个边界的风险预测、待退出名单 |

RPC 连续失败或恢复不发 Telegram，只写进日志；当天报告里如果有采集失败，会在「采集失败」部分列出。需要 RPC 告警时，把 `config/default.json` 的 `rpcFailAlertCount` 设为连续失败多少次后告警（例如 5），默认 0 表示关闭。

报告的标题只有一行事件摘要，例如 `【测试网】jail 1 · delegateOut 2 · 链质量 94.0%`。正文每个事件一行，没有内容的部分不显示。

## 部署到监控机器

需要 Node.js 20.18 或更高版本。脚本优先使用机器上已有的 pm2（`PATH` 里的 `pm2`，也就是正在运行的 pm2 守护进程对应的版本）；没有全局 pm2 时，使用项目依赖里自带的 pm2。也可以用环境变量 `PM2_BIN` 指定。

```bash
# 1. 拷贝整个目录到监控机器（不需要 node_modules、data、logs）
rsync -a --exclude node_modules --exclude data --exclude logs ./ user@host:~/dleq-validator-monitor/

# 2. 配置 Telegram
cd ~/dleq-validator-monitor
cp .env.example .env        # 填入 TELEGRAM_BOT_TOKEN 和 TELEGRAM_CHAT_ID

# 3. 先试运行：在控制台打印一份报告，不发送消息；再发一条测试消息确认 Telegram 配置
./scripts/pm2.sh test
./scripts/pm2.sh ping

# 4. 用 pm2 启动主网和测试网两个监控进程
./scripts/pm2.sh start

# 5. 设置开机自启（只需做一次）
./scripts/pm2.sh startup    # 会打印一条 sudo 命令，复制执行
./scripts/pm2.sh start      # 再执行一次，保存进程列表
```

以后更新代码：在监控机器上运行 `./update.sh`。它会：
1. 执行 `git pull --ff-only`；如果本地改过已跟踪的文件，会直接停下，不会覆盖。
2. 如果依赖有变化，执行 `npm ci`。
3. 执行 `pm2 restart` 重启主网和测试网两个监控进程；进程还没有启动过的话，就直接启动。

只更新其中一个网络：`./update.sh testnet` 或 `./update.sh mainnet`。

`scripts/pm2.sh` 的所有用法：

| 命令 | 作用 |
|---|---|
| `start [mainnet\|testnet]` | 需要时自动安装依赖，然后启动或重载进程，并执行 `pm2 save`。不带网络参数时两个都启动 |
| `stop [net]` | 停止进程 |
| `restart [net]` | 修改代码、配置或 `.env` 之后，用它重载 |
| `status` | 等同于 `pm2 ls` |
| `logs [net]` | 查看最近的日志 |
| `startup` / `unstartup` | 开启或取消开机自启（systemd 服务 `pm2-$USER`） |
| `test [net]` | 打印一份报告，不发送，也不改动 `data/` 下的状态 |
| `ping [net]` | 往配置的群或话题发一条测试消息 |

进程名为 `wan-monitor-mainnet` 和 `wan-monitor-testnet`，具体定义在 `ecosystem.config.js`：
- 进程崩溃后，等 10 秒自动重启；内存超过 300M 也会重启。
- 日志写在 `logs/<net>.out.log` 和 `logs/<net>.err.log`。
- 程序每次启动都会在群里发一条「Accountability 监控已启动」，机器重启后可以据此确认监控已经恢复。

开机自启依赖 `pm2 save` 保存的进程列表。如果这台机器上还有别的 pm2 进程，它们也会一起保存、一起恢复。

## 配置

- `config/default.json`：通用参数。包括每日报告时间 `reportTimes`（默认 `["12:00"]`，按 `timezone` 计算，可以写多个）、报告统计的时间窗口 `reportWindowHours`（默认 24 小时）、轮询间隔 `pollIntervalSec`、链质量阈值、Telegram 设置、时区。
- `config/mainnet.json` 和 `config/testnet.json`：每个网络各自的参数。包括 RPC 列表（按顺序故障切换）、chainId、区块浏览器地址、两个分叉的 epoch、问责参数（与 go-wanchain `posconfig` 一致），以及 `aliases`（地址到名字的映射，只用于显示）。
- `.env`：放密钥和环境覆盖项。

| 变量 | 说明 |
|---|---|
| `TELEGRAM_BOT_TOKEN` | bot 的 token |
| `TELEGRAM_CHAT_ID` | 群 id，可以用 `TELEGRAM_CHAT_ID_MAINNET` / `TELEGRAM_CHAT_ID_TESTNET` 按网络分别设置 |
| `TELEGRAM_THREAD_ID` | 开了话题的群里，要发到哪个话题。可以用 `_MAINNET` / `_TESTNET` 后缀按网络分别设置 |
| `TELEGRAM_PROXY` | 访问 Telegram 时使用的 HTTP 代理（可选，不设置就直连） |
| `RPC_MAINNET` / `RPC_TESTNET` | 覆盖 RPC 列表，多个地址用逗号分隔 |

没有设置 token 或群 id 时，消息只写进日志。

**代理（可选）**：
- 能直接访问 api.telegram.org 的机器：不设置 `TELEGRAM_PROXY`（或留空 `TELEGRAM_PROXY=`），直连。
- 要经过代理才能访问的机器：在 `.env` 里设置 `TELEGRAM_PROXY=http://127.0.0.1:7897`（换成实际代理地址）。

只有 `TELEGRAM_PROXY` 决定是否走代理，系统的 `HTTPS_PROXY` 环境变量不会被使用。代理只用于 Telegram，RPC 请求不经过代理。修改后用 `./scripts/pm2.sh ping` 测试，再 `./scripts/pm2.sh restart` 生效。启动日志会显示当前是直连还是走代理。程序启动时会把 DNS 结果设为 IPv4 优先，避免在代理服务器没有 IPv6 时，经 TUN 走 IPv6 的连接被重置。直连时报 `ECONNRESET` 的排查过程见 [docs/telegram-network-troubleshooting.md](docs/telegram-network-troubleshooting.md)。

**发到群里的某个话题**：
1. 用 @BotFather 创建 bot，把它拉进群，并确认它有在这个话题发言的权限。
2. 在目标话题里右键任意一条消息，选「复制消息链接」，得到 `https://t.me/c/<A>/<B>/<C>`。
3. 在 `.env` 里填 `TELEGRAM_CHAT_ID=-100<A>`、`TELEGRAM_THREAD_ID=<B>`。
4. 运行 `./scripts/pm2.sh ping` 发一条测试消息，确认消息出现在该话题里。
5. 用 `./scripts/pm2.sh restart` 让新配置生效。

**RPC 节点的要求**：问责事件是节点在处理 epoch 边界时写进本地 posdb 的。从快照同步过来、没有亲自处理过某个边界的节点，查询那个边界会返回空。所以 RPC 应该指向一直跟着链同步的升级版 gwan 节点。如果节点不支持问责 API，报告末尾会显示「采集失败：RPC 节点不支持问责 API」。目前主网公共节点 `gwan-ssl.wandevs.org:56891` 还没有这些 API。

## 状态与去重

`data/state-<net>.json` 保存以下内容：
- 已处理到的边界 epoch、日志扫描到的块号
- 已发送事件的 key、已通知过的分叉
- 上次报告的时间、上次的链质量等级

写文件时先写临时文件再改名，所以 pm2 重启后会从上次的位置继续，同一个事件不会重复推送。只有消息发送成功，这些游标才会前进；发送失败的事件，下一轮会重发。

## 开发

```bash
npm install
npm test                                                          # 单元测试
node bin/monitor.js --net testnet --once --dry-run --report-now   # 跑一轮，打印报告
```

目录结构：
- `src/collectors/`：各类数据的采集，分为 forks、accountability、exits、chainQuality
- `src/rules.js`：问责规则的 JS 移植，用于风险预测
- `src/report/format.js`：消息模板
- `src/notify/telegram.js`：Telegram 发送
- `src/scheduler.js`：主循环
- `config/pluto.json`：本地测试链用的配置，只在开发时用
