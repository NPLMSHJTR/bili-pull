# bili-pull

**中文简介** — 一个 B 站视频下载器：解析 DASH 码流、按字节区间分块并发下载、断点续传、备用 CDN 轮换、下载后校验长度；附带弹幕全量抓取（自己写的零依赖 protobuf 解码）、ASS 字幕生成、WBI 签名。运行时零依赖，只用 Node 标准库。

**English** — A Bilibili downloader. It resolves DASH streams, fetches them in parallel byte ranges, resumes interrupted files, rotates across CDN mirrors, and verifies the assembled length; it also pulls the full danmaku archive through a hand-written zero-dependency protobuf decoder, writes ASS subtitles, and signs WBI requests. No runtime dependencies — Node's standard library only.

```console
$ bili-pull info BV1GJ411x7h7
【官方 MV】Never Gonna Give You Up - Rick Astley
  BV1GJ411x7h7  av80433022  索尼音乐中国
  3:33  109,403,892 views  2.74% like rate
  153,017 danmaku  242,994 replies

  video tracks
    quality  id  codecs        height
    480P     32  av1+avc+hevc     480
    360P     16  av1+avc+hevc     360

  audio: 3 tracks, best 204 kbps

$ bili-pull download BV1GJ411x7h7 --quality 360p --chunk 0.5 --jobs 2 --out downloads
360P video [########################] 100.0% 1.0 MiB / 1.0 MiB (2/2 ranges)
  downloads/【官方 MV】... .m4s  1.0 MiB  2 range(s)
audio [########################] 100.0% 1.0 MiB / 1.0 MiB (2/2 ranges)
  downloads/【官方 MV】... .m4a  1.0 MiB
  no ffmpeg found; merge later with:
    ffmpeg -y -i "....m4s" -i "....m4a" -c copy "....mp4"
```

## 和参考项目的关系

本项目的形态参考了 [`judgeou/bilibili-api-client`](https://github.com/judgeou/bilibili-api-client)（TypeScript 写的 B 站下载器，扫码登录、多 P、番剧、直播、自带 ffmpeg、Vue 播放器，MIT，最后更新于 2023 年 6 月）。我只读了它的 README 与仓库文件清单，**没有复用其代码**，所有实现是从 B 站公开接口与线上前端包重新推导的。

参考项目已经解决的问题，我照做；它薄弱的地方，我换掉了：

| 方面 | 参考项目（README / 文件清单可见） | 本项目 | 为什么改 |
| --- | --- | --- | --- |
| ffmpeg | 仓库内自带两个二进制：`bin/ffmpeg_win32_x64.exe`（4.97 MB）与 `bin/ffmpeg_darwin_arm64`（5.04 MB） | 不内置，运行时探测系统 ffmpeg；缺失时打印可直接执行的合并命令 | 二进制会过期、只覆盖两个平台，且每次 clone 都要付这份体积 |
| 下载 | 整文件顺序下载 | 按字节区间分块 + 并发 + `.parts` 清单 + 断点续传 | 中断后不必从头再来 |
| 容错 | 未在 README 中说明 | 每个区间依次尝试主 CDN 与全部备用 URL，失败才放弃 | 单个边缘节点抖动不该让整个文件失败 |
| 完整性 | 未在 README 中说明 | 分块字节数校验 + 合并后与 `Content-Length` 比对，通过才改名 | 少一个静默损坏文件的来源 |
| 弹幕 | `src/dm.proto`（15.6 KB）+ protobuf 运行时 | 手写约 60 行最小 protobuf 解码器，只解需要的 6 个字段 | 为一个消息引入一整套运行时，代价过高 |
| WBI 签名 | 2023 年的接口尚未普遍要求 wbi | 实现 wbi 签名，并把置换表与线上前端包逐字核对 | B 站新接口的通用门槛 |
| 依赖 | `pnpm-lock.yaml` 62 KB | 运行时零依赖，开发期只有 `typescript` 与 `@types/node` | 依赖越少，越不容易被上游拖死 |
| 测试 | `test/` 只有一个 `json-to-ass.ts`（308 B） | 48 个单元测试，含本地 Range 服务器与自建 protobuf 样本 | 下载器最容易在边界条件上出错 |
| 登录 | 仅扫码登录 | 公开内容无需登录；`--cookie` / `BILI_COOKIE` 用于提高可用清晰度 | 多数人只是想把公开视频存下来 |
| 播放器 / 代理服务 | 带 Vue 播放器与一个 Node 代理服务 | 不提供 | 代理服务是 SSRF 面，且与“下载”这件事无关 |

参考项目支持而本项目**尚未**支持：番剧（`/bangumi/play`）、直播流、港澳台区域代理、扫码登录。这些不在本次范围内，README 末尾「限制」一节如实列出。

## 安装

需要 Node.js 18 或更高（开发与验证使用 Node 22.23.4）。

```bash
npm install
npm run build
node dist/src/cli.js --help

# 或者装成全局命令
npm link && bili-pull --help
```

运行时没有第三方依赖；`npm install` 只装 TypeScript 与 Node 类型声明。

## 命令

| 命令 | 作用 |
| --- | --- |
| `info <bvid\|av\|url>` | 标题、UP 主、时长、播放/点赞/弹幕数、分 P、可用清晰度与编码 |
| `download <bvid\|url>` | 下载视频轨与音频轨，可选合并为 mp4 |
| `danmaku <bvid\|url>` | 抓取弹幕并写成 `.ass` |
| `subtitle <bvid\|url>` | 抓取字幕轨并写成 `.srt` |
| `wbi` | 用一对“未签名被拒、签名放行”的请求自检签名 |

常用参数：

```
--quality 1080p|720p|80     清晰度上限（默认 1080p；拿不到就退到能拿到的最好一档）
--codec avc|hevc|av1        编码偏好（默认 avc；缺失时退到同档最高码率）
--page 3                    多 P 视频的第几 P；--all-pages 全部
--jobs 4                    并发区间数（默认 4）
--chunk 4                   单个区间大小，单位 MiB
--max-bytes 1048576         只取前 n 字节（预览用）
--no-mux                    保留 .m4s 与 .m4a，不合并
--cookie "SESSDATA=..."     账号 Cookie；也可用环境变量 BILI_COOKIE
--interval 400              两次请求之间的最小间隔，毫秒（默认 400）
--xml                      弹幕改用 XML 接口（单次请求，但有 1200 条上限）
```

## 本机实测（2026-12-09）

以下数字来自在本机对真实接口的实际运行，不是估算：

| 项 | 结果 |
| --- | --- |
| 元数据 | `BV1GJ411x7h7`：109,403,892 次播放、153,017 条弹幕、242,994 条评论；匿名可见 480P/360P，均有 AV1/AVC/HEVC 三种编码 |
| 分块下载 | 360P 视频与音频各按 512 KiB 分成 2 段，落盘各 1 MiB，字节数与预期一致 |
| 弹幕（protobuf 全量） | 1,405 条（滚动 1,178 / 顶部 144 / 底部 35 / 位置弹幕 48），时间跨度 0:00–3:31 |
| 弹幕（XML 接口） | 1,200 条——这是该接口的上限，不是视频的全部弹幕 |
| WBI 自检 | `view/detail` 未签名返回 `-352 风控校验失败`，签名后返回 `0` 并带回视频标题 |
| 置换表核对 | 64 项置换表与 `s1.hdslb.com` 上 `index-2fd552a8.js`（1.7 MB）中的原文逐字一致 |
| 单元测试 | 48 个，全部通过（`npm test`） |

## 设计要点

**下载是可续的。** 文件先按固定字节切成区间，每段落盘为独立 `.parts/NNNN.bin`，同目录的 `manifest.json` 记录总长与区间大小。重跑时长度吻合的分块直接计入进度、不再发请求；区间大小或总长变了才清空重来。合并用流式接续，不把分块读进内存。

**每个区间都试遍镜像。** `playurl` 会返回 `baseUrl` 与 `backupUrl[]`，单个区间按顺序尝试，全部失败才抛错，且失败的临时文件会被删掉以免污染。

**服务端支不支持 Range 要先问。** 探针只发一次 `Range: bytes=0-0`：回 `206` 且有 `Content-Range` 才走分块；回 `200` 说明它忽略区间，于是退化成单流下载。猜错会得到静默损坏的文件，所以这里不猜。

**礼貌是闸门的属性。** 所有请求（包括并发的分块）排在同一个 `RateGate` 后面，默认间隔 400 ms。提高 `--jobs` 只会填满等待窗口，不会提高请求频率。

**弹幕不存用户哈希。** B 站弹幕里带一个按用户 id 派生的哈希，本项目在解析层就丢掉它——下游只关心“谁在几分几秒说了什么”，不关心“是谁”。因此数据库和报告里都不存在这个字段。

**WBI 的关键细节。** `nav` 在未登录时返回 `-101`，但 `data.wbi_img` 里仍然有密钥。所以 `getEnvelope` 与 `getJson` 分开：前者不管业务码，后者要求 `code === 0`。若把两者合并，未登录用户就永远签不了名。

## 限制

- **不绕过付费与 DRM。** 1080P+、4K、8K 需要账号本身有权限；本项目只使用账号本来的权益，不伪造大会员，不处理任何加密流。
- **不做番剧与直播。** 它们走不同的接口与鉴权链路。
- **XML 弹幕接口封顶 1200 条**，所以默认走 protobuf 分段；`--xml` 仅用于只想发一个请求的场合。
- **ASS 的字宽是估算的**（中文按 1 em、西文按 0.55 em）。这只影响滚动字幕的进出位置，不影响时间轴、颜色与文本。
- **无 ffmpeg 时不合并**，会留下 `.m4s` 与 `.m4a` 并打印合并命令；两者都能被支持分离轨道的播放器直接播放。
- **默认请求间隔 400 ms**（约 2.5 次/秒）。把它调到很小既不礼貌，也更容易触发 `-412`。

## 合规说明

本项目只请求公开接口，用于把你**有权保存**的内容取回本地。请自行确认内容的使用范围：不要用于再分发他人作品，不要用它抓取需要付费或需要额外授权的内容。项目不包含任何绕过访问控制、绕过 DRM 或冒充付费身份的代码。

## 开发

```bash
npm run build      # tsc，输出到 dist/
npm test           # 编译后跑 48 个单元测试，全程不联网
npm run typecheck  # tsc --noEmit
```

测试覆盖：令牌桶节奏、退避重试的取舍（503 重试 / 404 不重试 / `-412` 重试）、本地 HTTP 服务器的分块下载与续传、忽略 Range 时的退化、`maxBytes` 截断、deflate 弹幕解析与实体解码、ASS 颜色与转义、protobuf varint 与截断检测、码流选择的质量上限与编码偏好。

源码约 2,150 行（`src/`），测试约 700 行（`test/`）。

## 引用

judgeou. *bilibili-api-client*. GitHub, 2023, github.com/judgeou/bilibili-api-client. 访问日期 2026-12-09.

## License

MIT. 见 [LICENSE](LICENSE)。
