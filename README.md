# Tyde 内网接入 POC

这个目录给你的是一套偏工程验证的 POC，不是成品架构。

目标是验证下面这条链路是否成立：

- 服务端机器安装并登录甲方 `redp/redpass`
- 客户端机器不安装甲方代理
- 客户端只连本地 `local-agent`
- `local-agent` 把请求发到服务端 `gateway`
- `gateway` 再代表客户端访问甲方内网站点

如果这条链路成立，浏览器/Electron 的页面渲染、拖拽、动态图像和多媒体处理就仍然发生在客户端本地，而不是远程桌面里。

## 目录

- [docs/solution-analysis.md](/Users/tianxiaobo/markup/proxy-admin/docs/solution-analysis.md): 方案分析和取舍
- [src/gateway.js](/Users/tianxiaobo/markup/proxy-admin/src/gateway.js): 跑在安装甲方代理的机器上
- [src/local-agent.js](/Users/tianxiaobo/markup/proxy-admin/src/local-agent.js): 跑在客户端机器上
- [src/internal-site.js](/Users/tianxiaobo/markup/proxy-admin/src/internal-site.js): 模拟甲方内网站点
- [src/smoke.js](/Users/tianxiaobo/markup/proxy-admin/src/smoke.js): 单机 smoke test

## 我从 PDF 里提炼出来的关键约束

基于 [2026平台概述——Tyde.pdf](/Users/tianxiaobo/Desktop/2026平台概述——Tyde.pdf)：

- Tyde 强调“数据零触碰”和“SSO 跨域作业”。
- 执行专家会跳转甲方系统作业，不是所有操作都在 Tyde 自己页面内完成。
- 验收走甲方 `API` 回传，因此最需要先验证的是“作业访问链路”，而不是业务 API 封装。

这和当前 POC 非常匹配。

## 本机快速验证

如果你的 shell 没有自动带出 Node，可先把自己的 Node 路径加进来，例如：

```bash
export PATH="$HOME/.nvm/versions/node/v22.14.0/bin:$PATH"
```

然后直接跑：

```bash
node src/smoke.js
```

它会在单机模拟 3 个角色：

- 内网站点
- 代理服务端 gateway
- 客户端 local-agent

成功时会输出一段 JSON，里面包含：

- 普通 HTTP 代理请求是否成功
- `CONNECT` 隧道是否成功
- WebSocket 升级是否成功
- 4MB 大文件拉取是否成功

## 两台 Mac 的真实验证方式

### 1. 在装了 `redp/redpass` 的服务端 Mac 上

先登录甲方代理，再启动网关：

```bash
node src/gateway.js --listen 0.0.0.0:18732 --token your-shared-token --allow red-internal.example.com,.corp.internal
```

如果你想先用模拟站点验证，也可以在服务端机器上启动：

```bash
node src/internal-site.js --listen 127.0.0.1:19080
```

### 2. 在没装甲方代理的客户端 Mac 上

启动本地代理：

```bash
node src/local-agent.js --listen 127.0.0.1:17890 --gateway SERVER_IP:18732 --token your-shared-token
```

### 3. 用浏览器验证

让浏览器或桌面端只对目标站点走本地代理 `127.0.0.1:17890`。

如果只是临时验证，可以直接把浏览器 HTTP 代理指到这个地址；如果是 Electron，通常更合理的是只对甲方域名做定向代理。

Electron 侧典型接法大致如下：

```js
await session.defaultSession.setProxy({
  proxyRules: 'http=127.0.0.1:17890;https=127.0.0.1:17890',
  proxyBypassRules: '<-loopback>'
});
```

## 这套 POC 的边界

- 已验证方向：HTTP、`CONNECT`、WebSocket 升级、大文件传输。
- 尚未覆盖：企业根证书分发、双向证书、设备姿态校验、浏览器指纹绑定、UDP/QUIC。
- 如果甲方站点强依赖“当前设备必须安装甲方代理”，那代理中继大概率不够，要切远程浏览器或远程桌面方案。

## 下一步建议

1. 先拿红薯公司的 1 个最小内网站点做真实连通性验证。
2. 记录它涉及的全部域名、证书要求、SSO 跳转方式和 WebSocket/长连接情况。
3. 如果链路能跑通，再把 `local-agent` 嵌进 Tyde 的 Electron/Tauri 宿主，做按项目动态代理规则下发。
