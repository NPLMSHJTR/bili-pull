/**
 * The browser player page, as one self-contained HTML string.
 *
 * It deliberately loads no bundler output: the page is served by `server.ts`, pulls
 * `dash.js` from a CDN at runtime, and draws danmaku on a canvas. Keeping it as a
 * string means `npm run build` produces a runnable server with no front-end step
 * and no `node_modules` in the shipped tree.
 */

export function playerHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>bili-pull player</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0b1020; color: #e6ecf6; font: 15px/1.6 ui-sans-serif, system-ui, sans-serif; }
  header { padding: 18px 22px; border-bottom: 1px solid #26314a; display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  h1 { font-size: 16px; margin: 0 12px 0 0; font-weight: 600; letter-spacing: .02em; }
  input { background: #111a30; border: 1px solid #2b3752; color: inherit; padding: 7px 10px; border-radius: 8px; min-width: 320px; font: inherit; }
  button { background: #1f3b6e; border: 1px solid #2f56a0; color: #dce8ff; padding: 7px 14px; border-radius: 8px; cursor: pointer; font: inherit; }
  button:hover { background: #264a86; }
  main { padding: 18px 22px 40px; max-width: 1100px; }
  #stage { position: relative; background: #000; border-radius: 12px; overflow: hidden; border: 1px solid #26314a; }
  #stage video { display: block; width: 100%; }
  #dm { position: absolute; inset: 0; pointer-events: none; }
  .row { display: flex; gap: 16px; align-items: center; margin-top: 10px; color: #8fa0b8; font-size: 13px; flex-wrap: wrap; }
  .chip { border: 1px solid #26314a; border-radius: 999px; padding: 3px 10px; }
  .err { color: #ff9b9b; }
  .ok { color: #5fe0b0; }
  select { background: #111a30; border: 1px solid #2b3752; color: inherit; border-radius: 8px; padding: 6px 8px; font: inherit; }
</style>
</head>
<body>
<header>
  <h1>bili-pull player</h1>
  <input id="target" placeholder="BV1GJ411x7h7 或 bilibili.com 视频链接" value="BV1GJ411x7h7">
  <button id="load">加载</button>
  <select id="page"></select>
  <button id="dmToggle">弹幕：开</button>
</header>
<main>
  <div id="stage">
    <video id="video" controls playsinline></video>
    <canvas id="dm"></canvas>
  </div>
  <div class="row">
    <span class="chip" id="status">待加载</span>
    <span class="chip" id="meta"></span>
  </div>
</main>
<script src="https://cdn.jsdelivr.net/npm/dash.js@4.7.4/dist/dash.all.min.js"></script>
<script>
const $ = (id) => document.getElementById(id);
const video = $("video"), canvas = $("dm"), ctx = canvas.getContext("2d");
let dmOn = true, items = [], player = null, cid = 0, aid = 0, duration = 0;

function setStatus(text, cls) {
  const el = $("status");
  el.textContent = text;
  el.className = "chip" + (cls ? " " + cls : "");
}

function resize() {
  const rect = video.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  canvas.style.width = rect.width + "px";
  canvas.style.height = rect.height + "px";
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener("resize", resize);
video.addEventListener("loadedmetadata", resize);

async function loadList(input) {
  const response = await fetch("/api/video?input=" + encodeURIComponent(input));
  const data = await response.json();
  if (!data.ok) throw new Error(data.error || "无法解析");
  const select = $("page");
  select.innerHTML = "";
  for (const page of data.pages) {
    const option = document.createElement("option");
    option.value = JSON.stringify({ bvid: data.bvid, aid: data.aid, cid: page.cid, page: page.page });
    option.textContent = "P" + page.page + " " + page.part;
    select.appendChild(option);
  }
  $("meta").textContent = data.title;
  return data;
}

async function loadDanmaku() {
  items = [];
  const segments = Math.min(20, Math.max(1, Math.ceil((duration || 600) / 360)));
  for (let index = 1; index <= segments; index += 1) {
    const response = await fetch("/api/danmaku?cid=" + cid + "&aid=" + aid + "&seg=" + index);
    const data = await response.json();
    if (data.ok) items = items.concat(data.items);
  }
}

function startPlayer(bvid, pageAid, pageCid) {
  cid = pageCid;
  aid = pageAid;
  if (player) { player.reset(); player = null; }
  const url = "/api/mpd?bvid=" + encodeURIComponent(bvid) + "&cid=" + cid;
  player = dashjs.MediaPlayer().create();
  player.initialize(video, url, true);
  player.on("error", (event) => setStatus("播放错误: " + (event.error ? event.error.message : "unknown"), "err"));
  video.play().catch(() => undefined);
  setStatus("加载中…");
  video.addEventListener("loadedmetadata", () => {
    duration = video.duration || 0;
    setStatus("就绪", "ok");
  }, { once: true });
  setTimeout(() => { loadDanmaku().catch(() => undefined); }, 800);
}

const lanes = [];
function draw() {
  requestAnimationFrame(draw);
  const rect = canvas.getBoundingClientRect();
  ctx.clearRect(0, 0, rect.width, rect.height);
  if (!dmOn || items.length === 0) return;
  const t = video.currentTime * 1000;
  const now = performance.now();
  for (const item of items) {
    const age = t - item.timeMs;
    if (age < 0 || age > 8000) continue;
    const lane = item.mode === 4 ? -1 : item.mode === 5 ? -2 : (item.lane || (item.lane = (item.timeMs / 1000) % 18 | 0));
    const y = lane === -1 ? rect.height - 34 : lane === -2 ? 34 : 24 + lane * 26;
    if (y < 0 || y > rect.height) continue;
    const p = age / 8000;
    const x = rect.width - p * (rect.width + 600);
    ctx.font = "20px 'Microsoft YaHei', sans-serif";
    ctx.fillStyle = item.color || "#ffffff";
    ctx.shadowColor = "rgba(0,0,0,.7)";
    ctx.shadowBlur = 3;
    ctx.fillText(item.text, x, y + 20 * Math.sin(now / 2000 + lane));
  }
}
requestAnimationFrame(draw);

$("load").onclick = async () => {
  try {
    setStatus("解析中…");
    const list = await loadList($("target").value.trim());
    const [first] = list.pages;
    if (!first) throw new Error("没有可播放的分P");
    startPlayer(list.bvid, list.aid, first.cid);
  } catch (error) {
    setStatus(String(error.message || error), "err");
  }
};

$("page").onchange = () => {
  try {
    const picked = JSON.parse($("page").value);
    startPlayer(picked.bvid, picked.aid, picked.cid);
  } catch (error) {
    setStatus(String(error.message || error), "err");
  }
};

$("dmToggle").onclick = () => {
  dmOn = !dmOn;
  $("dmToggle").textContent = dmOn ? "弹幕：开" : "弹幕：关";
};

resize();
</script>
</body>
</html>`;
}
