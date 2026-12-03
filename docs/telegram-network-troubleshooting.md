# 监控机无法发送 Telegram 消息：问题定位与解决

## 1. 现象

在监控机上手动发一份测试网报告：

```
node bin/monitor.js --net testnet --once --report-now
```

报告生成正常，发送到 Telegram 时失败。等了约 2.5 分钟（期间程序在重试）后报错：

```
[testnet] monitor v1.0.0 chain id 999 via https://gwan-ssl.wandevs.org:46891, telegram direct
Error: telegram: fetch failed (ECONNRESET); direct, no TELEGRAM_PROXY set
```

但在同一台机器、同一个 shell 里，用 curl 访问 Telegram 是成功的：

```
$ curl -sS -m 10 -o /dev/null -w '%{http_code}\n' https://api.telegram.org
302
```

同一台机器上 curl 成功、Node 失败，说明两者访问 Telegram 时走的是不同的网络路径。

## 2. 环境

- 机器上运行 sing-box，它有两个入口：
  - **TUN 虚拟网卡 `singtun0`**：通过修改路由表，把没有设置代理的程序的流量拦进 sing-box。
  - **HTTP/mixed 代理端口 `127.0.0.1:10081`**：只有主动设置了代理的程序才会连到这里。
- sing-box 路由：开了 `sniff` 和 `hijack-dns`，`geosite-cn`、`geoip-cn` 和内网地址走直连，其余流量（`final`）走 `proxy`。
- sing-box DNS：`dns-cn` 是 223.5.5.5，`dns-proxy` 是经过代理访问的 1.1.1.1（DoH），`final` 为 `dns-proxy`，`rules` 为空。
- 系统 DNS：由 systemd-resolved 管理。`wlp4s0` 网卡上配置的 DNS 是 223.5.5.5、119.29.29.29、192.168.1.1；`tailscale0` 上是 MagicDNS 100.100.100.100。
- shell 里设置了环境变量 `ALL_PROXY=http://127.0.0.1:10081`。

## 3. 定位过程

### 3.1 curl 为什么成功：它走的是代理端口

```
$ env | grep -i proxy
ALL_PROXY=http://127.0.0.1:10081
```

curl 会读取 `ALL_PROXY`，所以它把请求发给了 `127.0.0.1:10081`，并在 HTTP CONNECT 请求里直接写明了域名 `api.telegram.org`。sing-box 把这个域名原样交给代理服务器，由服务器在海外解析，因此成功。

### 3.2 Node 为什么失败：它不读代理环境变量

一个程序走不走代理，系统没有统一的机制，完全看程序（或它用的网络库）自己读不读这些环境变量：

| 程序或库 | 读取的代理变量 |
|---|---|
| curl | `http_proxy`、`https_proxy`、`ALL_PROXY`、`no_proxy` |
| wget、apt、git、pip、Python requests | `http_proxy`、`https_proxy`，一般不读 `ALL_PROXY` |
| Go net/http | `HTTP_PROXY`、`HTTPS_PROXY` |
| Node 的 fetch 和 http | 默认一个都不读。Node 24 可以用 `NODE_USE_ENV_PROXY=1` 打开，但也不认 `ALL_PROXY` |
| systemd 服务、pm2 开机自启 | 拿不到 shell 里设置的变量 |

Node 进程其实能读到 `ALL_PROXY` 这个变量（`process.env.ALL_PROXY` 有值），但它的 `fetch` 发请求时不会用它，而是按系统路由直接连接，于是流量进入了 TUN。

### 3.3 进入 TUN 后为什么失败：DNS 被污染

sing-box 的路由规则本身没有问题：`final` 是 `proxy`，Telegram 也不在 `geosite-cn` 里。于是继续检查 DNS：

```
$ getent ahosts api.telegram.org | head -1
31.13.67.33     STREAM api.telegram.org          # 系统 DNS 的结果：这是 Facebook 的 IP，典型的 DNS 污染

$ curl -s -H 'accept: application/dns-json' 'https://1.1.1.1/dns-query?name=api.telegram.org&type=A'
... "data":"149.154.166.110"                     # 经过代理问 1.1.1.1：真实的 Telegram IP

$ resolvectl status | grep -E 'Link|DNS Server'
Link 3 (wlp4s0)
Current DNS Server: 223.5.5.5
       DNS Servers: 223.5.5.5 119.29.29.29 192.168.1.1
Link 5 (tailscale0)
Current DNS Server: 100.100.100.100
```

### 3.4 完整的失败过程

1. Node 通过 glibc 向 systemd-resolved（127.0.0.53）查询 `api.telegram.org`。
2. resolved 使用 `wlp4s0` 上配置的 DNS（223.5.5.5）。这类按网卡配置的 DNS 查询会绑定在 `wlp4s0` 上发出，**不经过 TUN**，所以 sing-box 的 `hijack-dns` 拦不到。
3. 国内 DNS 返回了被污染的 IP：31.13.67.33。
4. Node 去连接 31.13.67.33:443，这次连接进入了 TUN。sing-box 通过 sniff 识别出域名 `api.telegram.org`，按规则走 `proxy`。
5. 但 sing-box 默认仍然连接**原来的目标 IP**。代理服务器去连 31.13.67.33（Facebook），TLS 握手里却说要访问 api.telegram.org，连接被对方断开。
6. Node 报错 `ECONNRESET`。

### 3.5 排除掉的可能

- **sing-box 路由规则**：默认走 `proxy`，sniff 和 hijack-dns 都已开启，规则配置正确。
- **sing-box DNS 配置**：所有域名都由经过代理的 1.1.1.1 解析，不会被污染。问题在于系统的 DNS 查询根本没有经过 sing-box。
- **`route.default_domain_resolver: dns-cn`**：它只在 sing-box 自己需要解析域名时才用到，例如解析代理服务器的地址、或者直连出站的目标是域名时。它不处理被劫持的 DNS 查询，也不处理走代理的域名连接，和这次的问题无关。

## 4. 可选的解决办法

| 办法 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **监控程序设置代理** | 在 `.env` 里设置 `TELEGRAM_PROXY=http://127.0.0.1:10081` | 只影响监控程序，不依赖系统 DNS 和 TUN | 只解决监控程序，其他程序照样有问题 |
| **方法 A：sing-box 用 sniff 出的域名去连接** | 在 tun inbound 上设置 `sniff_override_destination: true` | 不改系统 DNS | 这个字段从 1.11 起废弃，计划 1.13 移除，新的规则动作里没有对应写法；系统 DNS 仍是被污染的结果；只对能 sniff 出域名的 TLS/HTTP 连接有效 |
| **方法 B：系统 DNS 交给 sing-box 解析** | 在 sing-box 增加一个本地 DNS 入口，resolved 把所有查询发给它 | 从根上解决，所有程序拿到的都是正确 IP；只用到 sing-box 新版本支持的写法 | 整台机器的 DNS 依赖 sing-box 运行 |

**最终采用方法 B。**

## 5. 实施步骤（方法 B）

### 5.1 sing-box：增加本地 DNS 入口，并按国内外分流

```
sudo cp /etc/sing-box/config.json /etc/sing-box/config.json.bak
sudo jq '.inbounds += [{"type":"direct","tag":"dns-in","listen":"127.0.0.1","listen_port":1053}]
  | .route.rules = [{"inbound":"dns-in","action":"hijack-dns"}] + .route.rules
  | .dns.rules = [{"rule_set":"geosite-cn","server":"dns-cn"}]' \
  /etc/sing-box/config.json.bak | sudo tee /etc/sing-box/config.json >/dev/null
sudo sing-box check -c /etc/sing-box/config.json && sudo systemctl restart sing-box
```

- `dns-in` 监听 `127.0.0.1:1053`。不用 53 端口，是因为 resolved 和 libvirt 已经占用了；也不用 5353，因为那是 mDNS（avahi）的端口。
- 第一条路由规则：从 `dns-in` 进来的请求一律交给 sing-box 的 DNS 模块处理。
- DNS 分流：国内域名用 223.5.5.5 解析，避免国内网站被解析到海外 CDN；其余域名交给 `dns-proxy`（经过代理的 1.1.1.1）。

验证：

```
dig @127.0.0.1 -p 1053 api.telegram.org +short   # 应返回 149.154.x.x
dig @127.0.0.1 -p 1053 www.baidu.com +short      # 应返回国内 IP
```

### 5.2 systemd-resolved：把所有查询发给 sing-box

```
sudo cp /etc/systemd/resolved.conf /etc/systemd/resolved.conf.bak
```

在 `/etc/systemd/resolved.conf` 的 `[Resolve]` 下写入：

```ini
[Resolve]
DNS=127.0.0.1:1053
Domains=~.
```

注意：要写 `127.0.0.1:1053`，不要写 `8.8.8.8` 之类的公网地址。写公网地址时，查询要先经过 TUN、被 `hijack-dns` 截住，才会交给 sing-box；只要有一次没截住，就会被抢先返回假 IP。12 月 3 日的第二次故障就是这个原因，见第 8 节。

`Domains=~.` 的作用是让所有域名都默认交给这个 DNS。Tailscale 注册的 `ts.net` 域名更具体，仍然由 100.100.100.100 解析，MagicDNS 不受影响。

```
sudo systemctl restart systemd-resolved
```

如果 resolved 仍然把查询同时发给 `wlp4s0` 上的 DNS，污染的结果可能先回来。这种情况下把网卡上的 DNS 清掉：

```
sudo nmcli con mod "<wifi名>" ipv4.dns "" ipv4.ignore-auto-dns yes ipv6.ignore-auto-dns yes
sudo nmcli con up "<wifi名>"
```

### 5.3 验证

```
getent ahosts api.telegram.org | head -1          # 149.154.x.x
getent ahosts www.baidu.com | head -1             # 国内 IP
resolvectl query <机器名>.<tailnet>.ts.net        # 100.x，MagicDNS 正常
./scripts/pm2.sh ping testnet                     # Telegram 测试消息发送成功
```

**结果**：改完后 Node 直连能拿到 Telegram 的正确 IP，监控消息发送成功。但当时 resolved 实际配置的是 `DNS=8.8.8.8`，而不是 `127.0.0.1:1053`，所以只是有时成功，见第 8 节。

## 6. 注意事项与回滚

- **整台机器的 DNS 依赖 sing-box**：sing-box 停止后，整台机器都无法解析域名。如果遇到「所有网站都打不开」，先看 `systemctl status sing-box`。
- **回滚**：用备份覆盖回去并重启服务。如果清过网卡 DNS，再把它恢复：

  ```
  sudo cp /etc/systemd/resolved.conf.bak /etc/systemd/resolved.conf && sudo systemctl restart systemd-resolved
  sudo cp /etc/sing-box/config.json.bak /etc/sing-box/config.json && sudo systemctl restart sing-box
  sudo nmcli con mod "<wifi名>" ipv4.ignore-auto-dns no ipv6.ignore-auto-dns no   # 如果清过网卡 DNS
  ```

- **先让 sing-box 监听 1053，再改 resolved**：如果 resolved 先指向 `127.0.0.1:1053`，而这个端口上还没有程序在监听，整台机器会立刻无法解析任何域名。可以用 `sudo ss -lntup | grep 1053` 确认监听者是 `sing-box`。
- **改动时要保护 Tailscale MagicDNS**：不要直接改 `/etc/resolv.conf`，不要停用 systemd-resolved，也不要让发往 100.100.100.100 的查询被 sing-box 劫持。

## 7. 监控程序的相关改动

- `TELEGRAM_PROXY` 改为可选，并且是决定是否走代理的唯一开关：设置了就通过这个代理访问 Telegram，不设置或留空就直连。系统的 `HTTPS_PROXY`、`ALL_PROXY` 不再生效，所以在 shell 里手动运行和 pm2 开机自启时，行为一致。
- 地址格式写错（例如缺少 `http://`）时，启动直接报错，不会等到发消息才失败。
- 启动日志会显示 `telegram direct` 或 `telegram proxy http://…`；代理地址里如果带账号密码，会显示为 `***`。
- 方法 B 生效后，监控程序直连就能发送。`TELEGRAM_PROXY=http://127.0.0.1:10081` 可以设也可以不设；设了可以让监控程序不受系统 DNS 以后变化的影响。

## 8. 第二次故障（12 月 3 日）：分叉告警晚了 9 个多小时

### 8.1 现象

测试网在 12 月 3 日 08:00 进入 DleqV2 分叉（epoch 20790，块 46313039），但群里 17:10 才收到「【测试网】已进入 DleqV2 分叉」。12:00 的日报也到 17:27 才补发出来。

### 8.2 日志

测试网监控的日志里，08:00 之后每一轮都是发送失败，只有两次成功：

```
16:45:25 [testnet] telegram: fetch failed (ENOTFOUND); direct, no TELEGRAM_PROXY set
16:46:39 [testnet] 分叉: Error: telegram: fetch failed (ECONNRESET); direct, no TELEGRAM_PROXY set
16:50:10 [testnet] tick failed: Error: telegram: fetch failed (ECONNRESET); ...
...（大约每 3～4 分钟重复一次）
17:10:40 [telegram] 已发送：【测试网】已进入 DleqV2 分叉（chat … topic 3）
17:22:19 [testnet] startup notice: telegram: fetch failed (UND_ERR_CONNECT_TIMEOUT); ...
17:25:26 [testnet] startup notice: telegram: fetch failed (ECONNRESET); ...
17:27:24 [telegram] 已发送：【测试网】进入 DleqV2 分叉 · 问责分叉还有 6 天 14 小时（chat … topic 3）
```

（行首时间是北京时间，日志里另有一个 UTC 时间戳，这里省略。）

监控程序本身的行为是对的：发送失败的告警不会记为「已发送」，每一轮都会重试，直到 17:10 偶然发送成功。发送失败时，每次都要重试 5 次、每次最长等 20 秒，所以这期间每一轮大约要 3～4 分钟，而不是平时的 60 秒。

### 8.3 原因

```
$ resolvectl status | grep -E 'Global|Link|DNS Server|DNS Domain'
Global
Current DNS Server: 8.8.8.8
       DNS Servers: 8.8.8.8
        DNS Domain: ~.
Link 3 (wlp4s0)                 # 网卡上的 DNS 已清空
Link 5 (tailscale0)
Current DNS Server: 100.100.100.100
```

resolved 的全局 DNS 配的是 `8.8.8.8`，而不是第 5.2 节最终方案里的 `127.0.0.1:1053`。这种写法要靠 sing-box 的 TUN 把发往 8.8.8.8:53 的查询截住，交给 `hijack-dns`：

- 截住时：由 sing-box 经过代理解析，拿到正确 IP，发送成功（17:10、17:27 的两次）。
- 没截住时：查询直接发往 8.8.8.8:53。在国内，这类 UDP 查询会被抢先回一个假 IP，于是连接被重置（`ECONNRESET`）；没收到回复时就解析失败（`ENOTFOUND`）。

所以表现为时好时坏，大多数时候失败。

### 8.4 处理

1. 确认 1053 端口由 sing-box 监听，并且 sing-box 配置里有 `dns-in` 入口：

   ```
   sudo ss -lntup | grep 1053
   sudo jq '.inbounds[] | select(.tag=="dns-in")' /etc/sing-box/config.json
   dig @127.0.0.1 -p 1053 api.telegram.org +short      # 149.154.x.x
   ```

2. 把 `/etc/systemd/resolved.conf` 里的 `DNS=8.8.8.8` 改成 `DNS=127.0.0.1:1053`，然后重启 resolved。改完后的状态：

   ```
   Global
   Current DNS Server: 127.0.0.1:1053
          DNS Servers: 127.0.0.1:1053
           DNS Domain: ~.
   Link 5 (tailscale0)
   Current DNS Server: 100.100.100.100
           DNS Domain: <tailnet>.ts.net ~0.e.1.a.c.5.1.1.a.7.d.f.ip6.arpa
   ```

   系统查询现在直接发给 sing-box，不再依赖 TUN 截获；Tailscale 的 `ts.net` 域名仍由 MagicDNS 解析。

3. 验证并重启监控：

   ```
   for i in $(seq 10); do getent ahosts api.telegram.org | head -1; sleep 1; done   # 每次都是 149.154.x.x
   ./scripts/pm2.sh ping testnet
   ./scripts/pm2.sh restart
   grep -h 'telegram:' logs/testnet.err.log logs/mainnet.err.log | tail -5         # 之后不应再有新的失败
   ```

**状态**：DNS 已确认修好，连续 10 次 `getent` 都返回 `149.154.166.110`。但发送仍然时好时坏，原因在代理线路，见第 9 节。

### 8.5 经验

- **把方案落到实处后要核对实际配置**：方法 B 有过两版写法，机器上落地的是不稳定的那一版。改完后应该用 `resolvectl status` 核对 Global 下的 DNS 地址。
- **验证时要多查几次**：一次 `getent` 成功不能说明问题已经解决，这次的故障就是「有时成功」。
- **监控程序最好不依赖系统 DNS**：在 `.env` 里设置 `TELEGRAM_PROXY=http://127.0.0.1:10081`，监控会把域名直接交给代理服务器解析，系统 DNS 出问题也不影响告警。
- **送达延迟要能被发现**：这次告警晚了 9 个多小时，是看到消息时间才发现的。可以定期查看 `grep -h 'telegram:' logs/*.err.log`。

## 9. 第三层原因：hysteria2 代理线路不稳定（12 月 3 日）

### 9.1 现象

DNS 修好后，发送仍然时好时坏。改了启动通知的标题后，两次重启都没有收到「Accountability 监控已启动」：

```
17:51:51 [testnet] startup notice: telegram: fetch failed (ECONNRESET); direct, no TELEGRAM_PROXY set
17:55:40 [testnet] startup notice: telegram: fetch failed (ECONNRESET); direct, no TELEGRAM_PROXY set
```

和改标题无关：改之前（17:22、17:25）同样失败过，17:44 旧标题碰巧发送成功。

### 9.2 逐层排查

| 检查 | 命令 | 结果 | 结论 |
|---|---|---|---|
| DNS 结果 | `getent ahosts api.telegram.org`（10 次） | 每次都是 149.154.166.110；IPv6 是 2001:67c:4e8:f004::9 | 不再被污染 |
| 1053 端口由谁监听 | `sudo ss -lntup \| grep 1053` | sing-box（UDP 和 TCP） | 正常 |
| Node 直连 | `node -e "fetch('https://api.telegram.org')…"`（3 次） | 超时、ECONNRESET、ECONNRESET | 仍然失败 |
| 流量是否进入 TUN | `ip route get 149.154.166.110` | `dev singtun0 table 2022` | 进入了 TUN |
| 经过 TUN 的连接 | `curl --noproxy '*' -4/-6 …` | IPv4 超时；IPv6 TLS 被断开 | 失败 |
| sing-box 怎么分流 | `journalctl -u sing-box` | `inbound/tun[tun-in]` → `outbound/hysteria2[proxy]` | 分流正确，走了代理 |
| 代理能否连到这个 IP | `curl -x http://127.0.0.1:10081 -k -H 'Host: api.telegram.org' https://149.154.166.110` | 302 | 能连到 |
| 代理线路是否稳定 | 经过 10081 连 10 次 | **5 次超时**；5 次成功，各用 2.0～5.2 秒 | **不稳定** |
| sing-box DNS 是否稳定 | `dig @127.0.0.1 -p 1053 … +tries=1 +time=2`（10 次） | 1 次超时 | 偶尔超时 |
| resolved 到 sing-box | `resolvectl query`（10 次） | 0.32 秒一次，之后都是 0.00 秒（命中缓存） | 正常 |

另外，经过 TUN 的 curl 有两次报了 `Resolving timed out`。从日志看，这期间 sing-box 每 5 秒回答一次「cached A」，正好是系统解析器超时后重试的节奏。

### 9.3 结论

路由、分流、DNS 配置都是对的，**根本原因是 hysteria2 代理线路不稳定**。hysteria2 基于 UDP（QUIC），国内网络下 UDP 经常被限速或干扰：

- 连接 Telegram 时超时、被重置：数据经过这条线路时断了，对应监控日志里的 `ECONNRESET`、`UND_ERR_CONNECT_TIMEOUT`。
- DNS 偶尔超时：sing-box 缓存没命中时，要经过同一条线路去问 1.1.1.1，对应监控日志里的 `ENOTFOUND`。

走 10081 端口也一样不稳定，所以光把 `TELEGRAM_PROXY` 设成 10081 解决不了根本问题，只能去掉 DNS 那一环的失败。

### 9.4 处理

- **代理线路（根本解决，在 sing-box 和代理服务那边处理）**：换一个更稳定的节点，或者改用基于 TCP 的协议（如 VLESS+Reality、Trojan）；也可以配置多台代理自动轮换，见第 10 节。很多代理服务的同一个节点同时提供这几种协议。改完后再用 9.2 里「经过 10081 连 10 次」的命令确认。
- **监控程序（已完成）**：
  - 启动通知改为失败后每一轮重试，直到发送成功。如果比启动时间晚了 2 分钟以上才发出去，消息末尾会注明实际启动时间（提交 `7688467`）。
  - 启动通知的标题改为「Accountability 监控已启动」（提交 `bb96879`）。
  - 其他告警本来就是失败后每一轮重试，线路不稳定时会晚到，但不会丢。
- **建议**：在 `.env` 里设置 `TELEGRAM_PROXY=http://127.0.0.1:10081`，监控不再需要在本机解析 Telegram 域名，可以去掉 DNS 超时这一类失败。

## 10. 两台 hysteria2 自动轮换（sing-box urltest）

> 状态：已在监控机上配置。配置后经过 10081 连 Telegram 10 次，全部成功（302），每次 1.53～1.76 秒；此前同一测试是 5 次超时。还需要观察一段时间，确认长期稳定。

### 10.1 思路

sing-box 的 `urltest` 出口可以把几个代理编成一组：定期向测试地址发请求、测延迟，自动选用当前延迟最低、能连通的那个；某台连不上时，就切到另一台。

- 原来的 hysteria2 出口（`proxy`）改名为 `proxy-hy2-a`。
- 复制一份，换成第二台服务器，命名为 `proxy-hy2-b`。
- 新增一个名为 `proxy` 的 `urltest` 出口，把这两个包起来。

`route.final`、`dns-proxy` 的 `detour` 等原来引用 `proxy` 的地方都不用改，会自动用上这个 urltest 组。

### 10.2 配置结构

```json
"outbounds": [
  { "type": "hysteria2", "tag": "proxy-hy2-a", ...第一台，原配置不变... },
  { "type": "hysteria2", "tag": "proxy-hy2-b", ...第二台，只改服务器地址等... },
  { "type": "urltest", "tag": "proxy",
    "outbounds": ["proxy-hy2-a", "proxy-hy2-b"],
    "url": "https://www.gstatic.com/generate_204",
    "interval": "1m",
    "tolerance": 100,
    "idle_timeout": "30m",
    "interrupt_exist_connections": false },
  { "type": "direct", "tag": "direct" }
]
```

| 字段 | 作用 |
|---|---|
| `outbounds` | 参与轮换的代理列表 |
| `url` | 测速用的地址 |
| `interval` | 多久测一次，默认 3 分钟；线路不稳时建议 `1m` |
| `tolerance` | 单位毫秒；新代理要比当前代理快这么多才切换，避免来回抖动 |
| `idle_timeout` | 闲置多久后暂停测速 |
| `interrupt_exist_connections` | 切换时是否断开已有连接；`false` 表示已有连接继续用原来的代理 |

### 10.3 修改步骤

```
sudo cp /etc/sing-box/config.json /etc/sing-box/config.json.bak3

sudo jq --arg srv "<第二台服务器地址>" --argjson port 443 '
  (.outbounds[] | select(.tag=="proxy")) as $p
  | .outbounds |= map(if .tag=="proxy" then .tag="proxy-hy2-a" else . end)
  | .outbounds += [
      ($p | .tag="proxy-hy2-b" | .server=$srv | .server_port=$port),
      {"type":"urltest","tag":"proxy","outbounds":["proxy-hy2-a","proxy-hy2-b"],
       "url":"https://www.gstatic.com/generate_204","interval":"1m","tolerance":100,
       "idle_timeout":"30m","interrupt_exist_connections":false}
    ]' /etc/sing-box/config.json.bak3 | sudo tee /etc/sing-box/config.json >/dev/null

sudo jq '.outbounds[] | select(.tag=="proxy-hy2-b")' /etc/sing-box/config.json   # 核对第二台的参数
sudo sing-box check -c /etc/sing-box/config.json && sudo systemctl restart sing-box
```

复制出来的 `proxy-hy2-b` 除地址和端口外，其余参数与第一台相同。第二台的密码、TLS `server_name`（SNI）、端口跳跃 `server_ports`、混淆 `obfs` 如有不同，要用编辑器手动改；密码不要写在命令行上，以免留在 shell 历史里。

### 10.4 验证

在配置最外层加上 `"experimental": { "clash_api": { "external_controller": "127.0.0.1:9090" } }`（只监听本机），重启 sing-box 后：

```
# 分别测两台的延迟：返回 {"delay": 数字} 表示能连通
for p in proxy-hy2-a proxy-hy2-b; do echo -n "$p: "; curl -s "127.0.0.1:9090/proxies/$p/delay?url=https://www.gstatic.com/generate_204&timeout=5000"; echo; done

# urltest 当前选中的是哪一台
curl -s 127.0.0.1:9090/proxies/proxy | jq '{now, all}'

# 再连 10 次 Telegram，和 9.2 节「5 次超时」对比
for i in $(seq 10); do curl -x http://127.0.0.1:10081 -sS -m 10 -o /dev/null -w '%{http_code} %{time_total}s\n' https://api.telegram.org; done
```

配置后的实测结果（12 月 3 日）：

```
302 1.549435s
302 1.759035s
302 1.562540s
302 1.572858s
302 1.529805s
302 1.534818s
302 1.535202s
302 1.537958s
302 1.553703s
302 1.543106s
```

10 次全部成功，耗时稳定在 1.5～1.8 秒。对比 9.2 节：5 次超时，成功的 5 次各用 2.0～5.2 秒。

回滚：`sudo cp /etc/sing-box/config.json.bak3 /etc/sing-box/config.json && sudo systemctl restart sing-box`。

### 10.5 局限

- **按延迟选，不按丢包率选**：测速只是一次请求，测速那一刻正常的线路仍可能在两次测速之间断断续续。`interval` 调短可以减轻，但不能完全避免。
- **没有「这次失败就立刻换一台重试」**：urltest 只在测速时切换。
- **两台都是 hysteria2（UDP）**：如果问题在服务器或某条线路，轮换有效；如果是本地网络对 UDP 整体限速或干扰，两台会同时变差。多跑几次 10.4 的延迟测试：经常一好一坏，说明轮换有用；经常同时超时，就需要在组里加一个基于 TCP 的节点（VLESS+Reality、Trojan 等）。

## 11. 第四层原因：代理服务器没有 IPv6（12 月 3 日）

### 11.1 现象

配置轮换后，curl 经过 10081 已经稳定，但 sing-box 日志里仍有 IPv6 连接失败：

```
inbound/tun[tun-in]: inbound connection to [2001:67c:4e8:f004::9]:443
outbound/hysteria2[proxy-1]: outbound connection to [2001:67c:4e8:f004::9]:443
ERROR connection: connection download closed: remote error: dial tcp6 [2001:67c:4e8:f004::9]:443: connect: network is unreachable

inbound/tun[tun-in]: inbound connection to 149.154.166.110:443
outbound/hysteria2[proxy-1]: outbound connection to 149.154.166.110:443      # IPv4 正常
```

### 11.2 原因

- sing-box 的 DNS 策略是 `prefer_ipv4`，对 `api.telegram.org` 同时返回 IPv4（149.154.166.110）和 IPv6（2001:67c:4e8:f004::9）地址。
- Node 连接时会同时尝试 IPv4 和 IPv6，哪个先连上就用哪个。在 TUN 模式下，本机到 TUN 的连接是立即成功的，所以 Node 经常选中 IPv6。
- 代理服务器去连这个 IPv6 地址时报 `network is unreachable`：**代理服务器没有 IPv6 网络**，连接被断开，Node 报 `ECONNRESET`。
- 这也是 9.2 节里 `curl -6` 出现「TLS 被断开」、Node 比 curl 失败更多的原因：curl 默认先用 IPv4，Node 则会选中先连上的 IPv6。

### 11.3 处理

把 sing-box 的 DNS 策略改为只返回 IPv4：

```
sudo cp /etc/sing-box/config.json /etc/sing-box/config.json.bak4
sudo jq '.dns.strategy = "ipv4_only"' /etc/sing-box/config.json.bak4 | sudo tee /etc/sing-box/config.json >/dev/null
sudo sing-box check -c /etc/sing-box/config.json && sudo systemctl restart sing-box
```

副作用：整台机器访问所有域名都只用 IPv4，包括国内直连、本来能用 IPv6 的网站，一般感觉不到差别。回滚：用 `config.json.bak4` 覆盖回去并重启 sing-box。

### 11.4 验证

```
$ getent ahostsv6 api.telegram.org
::ffff:149.154.166.110 STREAM api.telegram.org      # IPv4 映射地址，说明已经没有真正的 IPv6 地址
::ffff:149.154.166.110 DGRAM
::ffff:149.154.166.110 RAW

$ for i in 1 2 3 4 5; do node -e "fetch('https://api.telegram.org').then(r=>console.log(r.status),e=>console.log(e.cause?.code||e.message))"; done
200
200
200
200
200
```

`::ffff:149.154.166.110` 不是真正的 IPv6 地址，而是 IPv4 地址的映射写法：查不到 IPv6 记录时，`getent ahostsv6` 会这样显示 IPv4 地址。Node 返回 `200` 而不是 curl 的 `302`，是因为 `fetch` 会自动跟随跳转。Node 连续 5 次全部成功，此前同样的测试是超时、ECONNRESET、ECONNRESET。

## 12. 总结

| 层次 | 问题 | 处理 | 状态 |
|---|---|---|---|
| 1 | 系统 DNS 绕过 sing-box，被污染成 31.13.67.33 | sing-box 增加 `127.0.0.1:1053` 入口，resolved 指向它（第 3、5 节） | 已解决 |
| 2 | resolved 误配成 `DNS=8.8.8.8`，查询时而没被 TUN 截获 | 改为 `DNS=127.0.0.1:1053`（第 8 节） | 已解决 |
| 3 | hysteria2 代理线路不稳定，10 次里 5 次超时 | 两台 hysteria2 用 urltest 自动轮换（第 9、10 节） | 已解决，10 次全部成功 |
| 4 | 代理服务器没有 IPv6，IPv6 连接被断开 | sing-box `dns.strategy` 改为 `ipv4_only`（第 11 节） | 已解决，Node 5 次全部成功 |

监控程序这边的相关改动：`TELEGRAM_PROXY` 改为可选（`1468e4a`）、关闭 RPC 告警（`49de38b`）、启动通知改名（`bb96879`）、启动通知失败后重试（`7688467`）。发送失败的告警每一轮都会重试，网络出问题时只会晚到，不会丢。

## 附：为什么测试网命令之后，群里出现了主网报告（推测，待确认）

`node bin/monitor.js --net testnet ...` 只会加载测试网配置，启动时会核对链 ID 必须是 999，消息标题前缀固定为 `【测试网】`，所以它不可能发出主网数据。

更可能的原因是：`update.sh` 同时启动了 pm2 里的 `wan-monitor-mainnet`。当时已经过了 12:00，如果 `data/state-mainnet.json` 里记录的上次报告时间早于今天 12:00，主网监控一启动就会立即补发当天的报告。两个网络发到的是同一个话题，看起来就像测试网命令发出了主网数据。

确认方法：

```
grep '已发送' logs/mainnet.out.log | tail -5
```

如果需要把两个网络的消息分开，在 `.env` 里分别配置 `TELEGRAM_THREAD_ID_MAINNET` 和 `TELEGRAM_THREAD_ID_TESTNET`。
