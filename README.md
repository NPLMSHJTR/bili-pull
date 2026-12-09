# bili-pull

**中文简介** — 一个 B 站下载器兼本地播放服务：解析 DASH 码流，按字节区间并发下载、断点续传、备用 CDN 轮换、下载后校验长度；支持番剧、直播（HLS 与 FLV 两条路都认）、弹幕全量抓取、字幕转 SRT/ASS、WBI 签名、扫码登录，以及一个本地播放页面。运行时零第三方依赖，只用 Node 标准库。

**English** — A Bilibili downloader with a local player server. It resolves DASH streams, fetches them in parallel byte ranges with resume and CDN rotation, verifies the assembled length, and also handles bangumi, live rooms (both HLS and FLV), the full danmaku archive, subtitles to SRT/ASS, WBI signing, QR login, and a browser player. No runtime dependencies — Node's standard library only.

## 与参考项目的功能对照

形态参考 [`judgeou/bilibili-api-client`](https://github.com/judgeou/bilibili-api-client)（TypeScript 下载器，MIT，2023 年 6 月后未更新）。我完整读了它的源码（`bilibili-api.ts`、`index-api.ts`、`toolkit.ts`、`server.ts`、`subtitle.ts`、`dandan-api.ts`），逐项对齐功能；**代码未复用**，全部按公开接口与线上前端包重新实现。

| # | 参考项目的功能 | 本项目 | 状态 |
| --- | --- | --- | --- |
| 1 | Cookie 本地持久化 `.cookie.json` | `.cookie.json`，权限 0600，可用 `--cookie-file` 改路径 | 已实现 |
| 2 | 扫码登录（终端画二维码 + 轮询） | 轮询与落 Cookie 已实现；终端**不画**二维码，改为打印二维码内容 URL | 部分 |
| 3 | 登录后问候（昵称/等级/硬币） | `whoami` 与登录后回显 | 已实现 |
| 4 | 交互式循环输入 | 无参数启动即进入交互模式，同时保留全部命令行参数 | 已实现 |
| 5 | 直播链接自动识别 | 自动分支到录制 | 已实现 |
| 6 | 普通视频 / 多 P | `--page`、`--all-pages` | 已实现 |
| 7 | 番剧 ep / ss（`pgc/view/web/season`） | `fetchSeason` + 剧集列表 | 已实现 |
| 8 | 分 P / 剧集选择 | `--page`；交互模式可逐条输入 | 已实现 |
| 9 | 是否使用 DASH（依赖 ffmpeg） | 恒用 DASH；无 ffmpeg 时保留 `m4s`+`m4a` 并打印合并命令 | 改进 |
| 10 | 编码选择 avc/hevc/av1 | `--codec`，缺失时退到同档最高码率 | 已实现 |
| 11 | 清晰度选择 | `--quality`（别名或数字），作为上限而非精确匹配 | 已实现 |
| 12 | 字幕下载 | SRT 与 ASS 两种，`--format` | 已实现 |
| 13 | DASH 下载 + ffmpeg 合并 | 区间分块 + 续传 + 镜像轮换 + 长度校验 + 合并 | 改进 |
| 14 | 直播录制（原项目靠 ffmpeg） | 按响应类型分支：FLV 直接追加，HLS 解析分片追加成 `.ts` | 改进 |
| 15 | CDN 主机替换（upos 映射） | `--cdn hw,kodo,cos`，保留 path 与 query | 已实现 |
| 16 | 区域代理（`API_PROXY_HOST`） | `--api-host` / `BILI_API_PROXY`，作用于 `/x` 与 `/pgc` | 已实现 |
| 17 | 弹幕 protobuf 分段 | 自写最小 protobuf 解码器，不引入运行时 | 改进 |
| 18 | 字幕 JSON → ASS | `cuesToAss` | 已实现 |
| 19 | 播放器静态页 + 弹幕叠加（含轨道避让） | 内置页面，自带画布弹幕与轨道分配；dash.js 随仓库自托管 | 已实现 |
| 20 | 浏览器 Cookie 会话 | 服务端内存会话 + HttpOnly Cookie，Cookie 不下发到前端 | 改进 |
| 21 | 弹弹play API 代理 | `/api/dandan/*` 转发到 `api.acplay.net`（GET） | 已实现 |
| 22 | `/api/to-mp4` | `/api/to-mp4?name=`，只处理下载目录内已有文件 | 改进 |
| 23 | `/api/exists-mp4` | 同名接口 | 已实现 |
| 24 | `/api/get-mp4`（含 Range） | `/api/file`，含 Range 与路径校验 | 改进 |
| 25 | `/api/get-login-url`、`get-login-info` | `/api/login/qr`、`/api/login/poll` | 已实现 |
| 26 | `/api/nav` | `/api/nav` | 已实现 |
| 27 | `/api/get-video-list` | `/api/video?input=` | 已实现 |
| 28 | `/api/request-playurl` | `/api/playurl` | 已实现 |
| 29 | `/api/request-mpd` | `/api/mpd`，手工生成 DASH 清单 | 已实现 |
| 30 | `/api/stream?url=` | `/api/stream?u=`，**HMAC 签名**（只代理本服务签发过的地址） | 改进 |
| 31 | `/api/dm-seg`、`/api/subtitles` | 同名，弹幕按段返回 | 已实现 |

## 相对参考项目改掉的问题

这些是我读源码时定位到的具体问题，逐条对应到改动：

- **开放代理（SSRF）**：原 `/api/stream?url=` 接受任意 URL，等于把本机变成请求跳板；本版只代理**自己签发过**的地址——MPD 里的 BaseURL 带 HMAC 签名，改一个字节就被拒。我先试过主机白名单，实测会把 B 站新启用的 CDN 域名一起拦掉，所以换成了签名。
- **路径穿越**：原 `/api/get-mp4/:filename` 把参数直接拼进 `./download/${filename}`；本版只接受纯文件名，并校验解析后的绝对路径仍在目录内。
- **监听 0.0.0.0**：原服务端默认对局域网开放；本版默认 `127.0.0.1`。
- **吞异常**：原 `request_dm` 用 `catch { return [] }` 把失败变成空数组；本版区分可重试与永久失败，错误带业务码与提示。
- **只下第一段**：原 `downloadVideoDurl` 在 `for` 循环里 `return`；本版逐段下载。
- **音轨假设**：原 `bestAudio = audio[0]`；本版按带宽取最大，并支持 Dolby/FLAC 优先组。
- **无重试、无续传、无校验**：本版按区间重试（指数退避 + 全抖动）、`.parts` 清单续传、分块与总长双重校验。
- **无节流**：本版所有请求（含并发分块）共用同一个限速闸门，默认 400 ms 间隔。
- **依赖过重**：原项目 12 个运行时依赖（axios、express、protobufjs、qrcode 等）；本版运行时零依赖。
- **二进制入库**：原仓库提交了两个约 5 MB 的 ffmpeg；本版只探测系统 ffmpeg，缺失时打印命令。
- **无测试**：原 `test/` 只有一个 `json-to-ass.ts`；本版 83 个测试。

## 安装与命令

```bash
npm install        # 只装开发期的 typescript 与 @types/node
npm run build
node dist/src/cli.js --help
```

| 命令 | 作用 |
| --- | --- |
| `info <target>` | 元数据、分 P、可用清晰度与编码；直播则显示房间状态 |
| `download <target>` | 视频 / 番剧 / 直播（自动识别） |
| `danmaku <target>` | 全量弹幕 → `.ass` |
| `subtitle <target>` | 字幕 → `.srt`（`--format ass` 可转 ASS） |
| `live <room>` | 录直播，Ctrl+C 停止 |
| `login` / `logout` / `whoami` | 扫码登录、清除 Cookie、查看账号 |
| `serve` | 本地播放页 + JSON API |
| `wbi` | 用一对「未签名被拒、签名放行」的请求自检 |

`target` 可以是 BV 号、av 号、视频链接、`bangumi/play/ep…`、`bangumi/play/ss…`、直播间链接。

## 播放服务接口

| 路由 | 说明 |
| --- | --- |
| `GET /` | 播放页（dash.js + 弹幕画布） |
| `GET /api/health` | 健康检查 |
| `GET /api/video?input=` | 解析目标，返回分 P 列表 |
| `GET /api/playurl?bvid&cid&qn` | 码流清单与可用清晰度 |
| `GET /api/mpd?bvid&cid` | 动态生成 DASH 清单，BaseURL 指向本站代理 |
| `GET /api/stream?u=` | 流代理（主机白名单） |
| `GET /api/danmaku?cid&aid&seg` | 弹幕段（protobuf，失败回落 XML） |
| `GET /api/subtitles?bvid&cid` | 字幕轨与内容 |
| `GET /api/file?name=` | 下载目录内文件，支持 Range |
| `GET /api/exists-mp4?name=` / `GET /api/to-mp4?name=` | 检查 / 转封装为 mp4 |
| `GET /api/login/qr` / `GET /api/login/poll?key=` | 扫码登录 |
| `GET /api/dandan/*` | 转发弹弹play API |

## 本机实测（2026-12-09）

| 项 | 结果 |
| --- | --- |
| 番剧 | `ep508406` → 《间谍过家家》35 集；匿名可见 480P/360P，各含 AV1/AVC/HEVC |
| 直播 | 房间 6 → 实际 7734200，状态 live，4 档清晰度（原画/蓝光/超清/高清） |
| 直播录制 | 10 秒写入 914,283 字节，文件头为 `FLV`，达到字节上限后正常停止 |
| 播放服务 | `/` 200；`/api/video` 200；`/api/mpd` 200 且 9 条 Representation 全部走代理；`/api/danmaku` 返回 1,405 条；伪造外站 URL 被 403 |
| WBI | `view/detail` 未签名 `-352`、签名 `0`；置换表与线上 `index-2fd552a8.js` 逐字一致 |
| 弹幕叠加 | 无头 Chrome 实测：1406 条弹幕、视频播放中、画布墨迹 66,917 像素；关弹幕后归零；占屏 50%→100% 后墨迹升至 170,515 |
| 测试 | 90 个，全部通过（`npm test`，全程不联网） |

## 限制

- **登录不画二维码**：终端只打印二维码承载的 URL，用手机打开即可确认；原项目用 `qrcode` 在终端渲染图片。
- **弹幕样式有两处差异**：只渲染滚动/顶部/底部三类，B 站的高级弹幕（mode 7）与代码弹幕（mode 8）不绘制；字号按容器高度缩放（360px 高时等于原项目的 30px），超出部分的弹幕直接丢弃而不是挤在同一行。
- **直播 fMP4 拒绝录制**：若某房间只给 fMP4 分片，本工具明确报错而不是写出坏文件。
- **弹弹play 转发未联测**：路由已实现，但本次未对 `api.acplay.net` 实际发起请求。
- **不绕过付费与 DRM**：1080P+/4K/8K 取决于账号本身权益；不伪造大会员，不处理加密流。
- **区域代理需要可用代理**：`--api-host` 只是换域名，代理本身需你自备。

## 弹幕叠加怎么做的

参考项目用 `danmaku` 这个 npm 库，轨道避让藏在库里。这里把它拆成一个可单测的纯函数 `assignLanes`：

- 滚动弹幕从右向左，速度为 `(屏宽 + 文字宽) / 8s`，所以文字越长走得越快；
- 复用一条轨道要同时满足「前一条的尾巴已完全进入画面」和「前一条退场时刻 − 新一条进场时刻 ≤ 屏宽 / 新速度」，第二条是为了防止更宽的后来者追上前面那条；
- 顶部、底部、滚动**共用同一套轨道占用**：定值弹幕在它停留的 4.5 秒内占住整行，滚动弹幕必须绕开；顶部与底部在屏幕两端，允许共用轨道号；
- 所有轨道都满时直接丢弃，而不是叠在一起——这是可读性的取舍，丢弃数量可以从 `弹幕 N` 与画面上实际出现的条数看出来。

同一份实现既跑单元测试，也被 `toString()` 嵌进播放页，不存在两份代码各自演化的问题。字体与颜色跟参考项目一致：SimHei 优先、白字、四向黑色描边、按弹幕自带颜色着色；字号以 360px 高容器下的 30px 为基准按比例缩放。

## 第三方代码

`vendor/dash.all.min.js` 是 [dash.js](https://github.com/Dash-Industry-Forum/dash.js) v4.7.4（BSD-3-Clause），许可证全文见 `vendor/dash.LICENSE.md`。自托管而不是走 CDN，是因为本地播放器不该依赖外网 CDN 可达——实测中 CDN 走了 7 秒才响应，且部分镜像不可用。

## 合规说明

本项目只请求公开接口，用于把你**有权保存**的内容取回本地。请自行确认使用范围：不要用于再分发他人作品，不要抓取需要额外授权的内容。项目不含绕过访问控制、绕过 DRM 或冒充付费身份的代码。

## 开发

```bash
npm run build      # tsc → dist/
npm test           # 编译后跑 83 个测试
npm run typecheck  # tsc --noEmit
```

源码约 4,100 行（`src/`）。测试覆盖：限速与重试取舍、区间续传与忽略 Range 的退化、protobuf varint 与截断、弹幕实体与 ASS 颜色、HLS 播放列表解析与分片拼接、FLV 流写入、HMAC 签名的拒收与路径校验、Cookie 文件权限，以及**按 60fps 模拟弹幕位置、断言同一轨道内零重叠**（滚动对滚动、定值对滚动都验）。

引用：judgeou. *bilibili-api-client*. GitHub, 2023, github.com/judgeou/bilibili-api-client. 访问日期 2026-12-09.

## License

MIT. 见 [LICENSE](LICENSE)。
