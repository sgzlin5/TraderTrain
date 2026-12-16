# TraderTrain 账号中心（ECS）

纯标准库 Python 3.11+ 服务：注册 / 登录 / 租约续期（Ed25519）。

## 文件
- `auth_server.py`：HTTP(S) 服务 + SQLite 存储（`users/devices/invite_codes/leases`）
- `admin_cli.py`：邀请码、用户封禁/延期/改密、租约吊销、keygen
- 依赖 `tools/license_gate.py`（部署时放到同目录或 `../tools/`）

## 规则
- 开放自助注册：用户名 + 密码（客户端自动附带机器码 fp，只记录设备不限制登录）
- 邀请码可选：不填默认账号 **30 天**；填了按邀请码天数；无效/停用/过期/用完均拒绝
- 本地租约 TTL **7 天**（到期前 2 天自动向服务器续期；过期 7 天内仍可续期，超出需重新登录）
- 密码 scrypt（n=2^14, r=8, p=1），失败 5 次锁 10 分钟，按 IP 限流

## 部署示例（ECS）
```
~/trainer-api/
  auth_server.py
  admin_cli.py
  license_gate.py
  server.key          # Ed25519 租约签名私钥（仓库外生成/保管）
  tls.crt / tls.key   # 自建 CA 签发的服务端证书（IP SAN）
  data/auth.db
```
启动：
```
python3 auth_server.py --host 0.0.0.0 --port 8443 --db data/auth.db --key server.key \
  --tls-cert tls.crt --tls-key tls.key
```
安全组放行 8443/TCP；客户端内置 `tools/cloud_ca.pem` 校验证书。

## 管理
```
python3 admin_cli.py invite add --days 365 --code VIP-365 --max-uses 10
python3 admin_cli.py invite list
python3 admin_cli.py user list
python3 admin_cli.py user ban|unban|expire|passwd USERNAME
python3 admin_cli.py lease revoke-user USERNAME
```
