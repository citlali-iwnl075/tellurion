# mailCalendar 测试用自签凭证

这里的凭证**只供本机测试用途**（`tests/mailCalendar/imap.test.ts` 起本机 TLS 假 IMAP 服务器时使用），
不是任何线上服务的凭证，也绝不可用于生产环境。测试时是把 `localhost-cert.pem` 当作 `ca` 注入客户端的
`createImapClient({ ca })` 来验证「凭证验证开着、主机名验证开着」的行为，不是关闭验证。

| 文件 | 用途 |
| --- | --- |
| `localhost-key.pem` / `localhost-cert.pem` | 假 IMAP 服务器凭证；自签、`CA:TRUE`、`CN=localhost`、SAN `DNS:localhost, IP:127.0.0.1`、EKU serverAuth |
| `openssl.cnf` | 上面凭证的 openssl 设定 |
| `other-ca-key.pem` / `other-ca-cert.pem` / `other-ca.cnf` | 无关的 CA，用来测「信任错 CA 必须 CONNECT_FAILED」 |
| `wronghost-key.pem` / `wronghost-cert.pem` / `wronghost.cnf` | 受信任但签给 `other.invalid` 的凭证，用来测「主机名不符必须 CONNECT_FAILED」 |

以 Git 自带的 openssl 产生（有效 7300 天；测试都在本机执行，凭证与测试同批产生）：

```
openssl req -x509 -newkey rsa:2048 -nodes -keyout localhost-key.pem -out localhost-cert.pem \
  -days 7300 -config openssl.cnf
```
