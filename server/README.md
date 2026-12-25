# TraderTrain 账号中心（ECS）

纯标准库 Python 3.11+ 服务：注册 / 登录 / 租约续期（Ed25519）。

## 文件
- `auth_server.py`：HTTP(S) 服务 + SQLite 存储（`users/devices/invite_codes/leases`）
- `daily_score.py`：用标准 1 分钟行情复核每日挑战的成交与计分
- `daily-calendar.json`：每日题候选交易日及对应行情分片的 SHA-256
- `smtp.example.json`：注册验证码发件配置示例
- `admin_cli.py`：邀请码、用户封禁/延期/改密、租约吊销、keygen
- 依赖 `tools/license_gate.py`（部署时放到同目录或 `../tools/`）

## 规则
- 客户端不内置服务器 IP/端口：用户在登录页或个人信息页手动填写服务器地址与端口，仅保存在本机 `cloud.json`
- 开放自助注册：用户名 + 密码（客户端自动附带机器码 fp，只记录设备不限制登录）
- 邀请码可选：不填默认账号 **30 天**；填了按邀请码天数；无效/停用/过期/用完均拒绝
- 本地租约 TTL **7 天**（到期前 2 天自动向服务器续期；过期 7 天内仍可续期，超出需重新登录）
- 密码 scrypt（n=2^14, r=8, p=1），失败 5 次锁 10 分钟，按 IP 限流
- 每日题、挑战领取资格、成绩提交和日榜/周榜统一按北京时间自然日划分，每日 00:00 换题。题面历史行情仍使用纽约交易日 09:30–16:00。

## 部署示例（ECS）
```
~/trainer-api/
  auth_server.py
  daily_score.py
  daily-calendar.json
  admin_cli.py
  license_gate.py
  server.key          # Ed25519 租约签名私钥（仓库外生成/保管）
  tls.crt / tls.key   # 自建 CA 签发的服务端证书（IP SAN）
  data/auth.db
  data/smtp.json       # 从 smtp.example.json 复制后填写实际凭据
  data/bin/ES-1m/ES-1m-<year>.bin
  data/bin/NQ-1m/NQ-1m-<year>.bin
  data/bin/GC-1m/GC-1m-<year>.bin
```
启动：
```
python3 auth_server.py --host 0.0.0.0 --port 8443 --db data/auth.db --key server.key \
  --tls-cert tls.crt --tls-key tls.key --daily-data-dir data/bin
```
安全组放行 8443/TCP；客户端内置 `tools/cloud_ca.pem` 校验证书。

### 连接与健康检查

- TLS 握手在各连接的工作线程内完成，握手超时为 8 秒，已建立连接的 I/O 超时为 60 秒。
- `GET /api/health` 无需登录，可用于服务探活。数据库可读时返回 HTTP 200（含 `database`、`uptimeSec`），数据库不可用时返回 HTTP 503。
- 客户端优先尝试直连，在网络故障时切换系统代理，短期记住成功的线路。安全请求最多尝试三次，重试采用指数退避和随机抖动，TLS 证书校验始终开启。注册、登录、验证码等非幂等调用仅在请求尚未发送时重试。
- 客户端后台每分钟探测健康接口，失败时逐步降低探测频率。登录页、控制台及个人信息页显示最近一次连接状态；账号续期在后台执行。纯离线授权不发起健康探测。
- 打包版客户端的网络诊断记录位于 `%LOCALAPPDATA%\TraderTrain\server.log`。服务端在标准错误输出记录 TLS 握手失败和健康检查异常，可通过部署服务的日志查看。两处日志均不记录请求正文、密码或授权令牌。

配置验证码发件服务器后，将 `data/smtp.json` 限制为服务账号可读。可用 `TT_SMTP_CONFIG` 指定其他位置。

部署每日挑战时，把客户端 `data/manifest.json` 对应的 ES、NQ、GC 年度二进制分片与日历一同部署。标准行情更新后，在仓库根目录运行 `python tools/build_daily_calendar.py` 重新生成日历，再同步客户端内置包和服务端文件。排行榜只展示成交明细通过服务端校验的成绩。客户端与服务端需要一同升级。

## 管理
```
python3 admin_cli.py invite add --days 365 --code VIP-365 --max-uses 10
python3 admin_cli.py invite list
python3 admin_cli.py user list
python3 admin_cli.py user ban|unban|expire|passwd USERNAME
python3 admin_cli.py lease revoke-user USERNAME
```
