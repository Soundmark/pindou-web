# 云端图纸精修 MCP

AI 助手通过云端 MCP 读写一个 Pindou 账号的「我的图案」。部署后无需打开网页。AI 根据 PNG 预览和格子色号决定怎么改，服务校验修改范围、生成预览、上传新 ZIP 与缩略图并创建私有草稿。服务本身不调用生图模型。

可以这样让助手执行任务。

> 找到我最近保存的「小猫」，修一下左眼高光，清掉脸颊的孤立杂色。保留黑色轮廓和透明背景，对比修改前后，另存一份新草稿，告诉我改了多少格。

## 线上独立服务

生产地址为 `https://fittingprogress.top/pindou/mcp`。机器人接入和工作流程见 [BOT.md](BOT.md)。凭据只交给可信客户端。持有密钥可读取已绑定账号的全部「我的图案」并新建草稿。

- 独立 Node 服务监听 `127.0.0.1:3116`，仅代理精确路径 `/pindou/mcp`。服务单元和 nginx 配置见 [deploy](deploy/)。现有拼豆 API 和 Next.js 均无需重启。
- 用 `pnpm install --frozen-lockfile` 和 `pnpm build:mcp` 生成 `build/mcp/server.cjs`。服务器的 `/opt/pindou-mcp` 放置构建产物、Node 20 可执行文件及 Linux 版 `sharp@0.34.5`。更新前备份原构建，替换后仅重启 `pindou-mcp`。
- 系统用户为 `pindou-mcp`。服务密钥放在 root 专用的 `/etc/pindou-mcp.env`，权限 600，变量为 `PINDOU_MCP_KEY`。更换密钥并重启服务可撤销旧客户端访问。
- 在有 SSH 部署权限的电脑上，设置 `PINDOU_SSH_TARGET` 为部署主机，再运行 `pnpm mcp:bind` 并扫描本机弹出的微信小程序码。扫码确认会绑定或更换整个服务的账号。登录凭据通过 SSH 标准输入传输，保存到服务私有目录 `/var/lib/pindou-mcp/login`，服务接收后端续期响应头自动更新它。登录过期时重新扫码。未绑定时可验证连接、列出工具和查色。
- 用 `systemctl is-active pindou-mcp` 验证服务。未带凭据的 POST 应返回 401。发布后用 MCP 客户端检查工具清单和查色，再用 `list_my_patterns` 检查账号。不要为测试向生产账号写入图纸。

## 可选的 Next.js 部署

服务随 Web 项目运行，需要 Node.js 和 HTTPS。将以下变量放入部署平台的服务端密钥配置，开发时可以放在不入库的 `.env.local`。不要使用 `NEXT_PUBLIC_` 前缀，不要将凭据发给聊天助手。

| 变量 | 用途 |
| --- | --- |
| `PINDOU_MCP_KEY` | 单独生成的随机密钥，至少 32 个字符。可用 `openssl rand -hex 32` 生成 |
| `PINDOU_API_TOKEN` | 目标账号经现有 Pindou 登录流程取得的 JWT 原值，不含 Bearer 前缀。只保存在服务端 |
| `PINDOU_API_BASE_URL` | 后端 HTTPS 地址，默认 `https://fittingprogress.top/pindou` |
| `PINDOU_OSS_ORIGIN` | 允许上传的 OSS 源，默认 `https://pindou-house.oss-cn-hangzhou.aliyuncs.com`，须与上传策略的 host 一致 |

1. 运行 `pnpm install --frozen-lockfile`、`pnpm build` 和 `pnpm start`。代理需将 `/api/mcp` 转发给 Next.js，并保留 Authorization 请求头。关闭该路径的请求体和鉴权头日志。
2. 在支持自定义授权头的 MCP 客户端中添加 Streamable HTTP 服务，URL 为 `https://<Web 域名>/api/mcp`，通过客户端密钥配置设置 `Authorization: Bearer <PINDOU_MCP_KEY>`。客户端只需要 MCP 密钥。
3. 先调用 `list_my_patterns` 核对账号和图纸，再让助手优化选中的图纸。新草稿会出现在同一账号的「我的图案」中。

持有 MCP 密钥的客户端可读取该账号全部私有图纸、创建新草稿。只给可信的个人助手使用，不适合多个用户共用。服务不实现 OAuth，拒绝带 Origin 的浏览器调用。缺少密钥或两个密钥相同会返回 503，MCP 密钥不匹配返回 401。更换密钥并重启可撤销客户端访问。Pindou 登录过期后需要更新服务端 JWT 并重启，服务不会持久化续期凭据。

## 工具流程

| 工具 | 输入与行为 |
| --- | --- |
| `list_my_patterns` | `page` 从 1 开始，`pageSize` 默认 20，最多 50。只返回图纸摘要 |
| `inspect_pattern` | 输入 `id`，可指定 `region`。返回版本 `revision`、图片和色号统计。区域不超过 1024 格时附逐行色号 |
| `find_colors` | 输入 `hex`，返回六个接近的 MARD 色号 |
| `preview_edits` | 输入 `id`、`revision` 和编辑参数。返回前后两张图、变化格数及范围、`previewId`。不上传文件 |
| `save_draft_copy` | 重发预览参数并加上 `previewId`，可选 `title`。重读原图并校验版本与结果，再用不含 `_id` 的 `saveMy` 创建一份新草稿，返回 ID 和路径 |

坐标从左上角的零开始，选区内也用全图坐标。`region` 为 `{x,y,width,height}`。`protect` 可锁定色号，点号表示空格。先用 `denoise` 去杂色，再用 `replace` 同时换色，最后按 `paint` 逐格绘制。编辑参数均可选，至少要产生一格改动。

```json
{
  "id": "<图纸 ID>",
  "revision": "<inspect_pattern 返回的版本>",
  "region": { "x": 8, "y": 6, "width": 12, "height": 10 },
  "protect": ["H07", "."],
  "denoise": "light",
  "paint": [{ "x": 12, "y": 9, "color": "H01" }]
}
```

目前支持边长不超过 256 格的 MARD 图纸，ZIP 和解压后的 pattern.json 各限 16 MiB。网页本地未保存的修改、公开广场的作品不在读取范围内。上传和创建草稿是分开的请求，失败可能留下未关联的上传文件。每次成功保存都会新建草稿，网络超时时先列出图纸检查，避免重复保存。

运行 `pnpm test:mcp` 使用真实 MCP 客户端和模拟后端验证流程，不访问线上账号。
