/**
 * The browser player page, as one self-contained HTML string.
 *
 * The danmaku renderer follows the reference client's choices: the SimHei stack, a
 * 30 px base size at its 640×360 container (scaled here by height), white text with a
 * black outline, right-to-left scrolling, mode 4 pinned to the bottom, mode 5 pinned
 * to the top, a selectable share of the screen, and hide/show.
 *
 * What the reference gets from the `danmaku` package — lane allocation — is embedded
 * here as the compiled source of `assignLanes`. One implementation, unit-tested in
 * `test/danmaku-layout.test.ts`, then shipped verbatim into the page. The alternative
 * (a second copy written in the template) is how the two drift apart.
 */

import { assignLanes } from "./danmaku-layout.js";

export function playerHtml(): string {
  const allocator = assignLanes.toString();
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>bili-pull player</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0b1020; color: #e6ecf6; font: 15px/1.6 ui-sans-serif, system-ui, sans-serif; }
  header { padding: 16px 22px; border-bottom: 1px solid #26314a; display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  h1 { font-size: 16px; margin: 0 10px 0 0; font-weight: 600; letter-spacing: .02em; }
  input { background: #111a30; border: 1px solid #2b3752; color: inherit; padding: 7px 10px; border-radius: 8px; min-width: 300px; font: inherit; }
  button { background: #1f3b6e; border: 1px solid #2f56a0; color: #dce8ff; padding: 7px 12px; border-radius: 8px; cursor: pointer; font: inherit; }
  button:hover { background: #264a86; }
  button.off { background: #2a2f42; border-color: #3a4258; color: #9aa8c0; }
  select { background: #111a30; border: 1px solid #2b3752; color: inherit; border-radius: 8px; padding: 6px 8px; font: inherit; }
  label { color: #8fa0b8; font-size: 13px; display: inline-flex; gap: 6px; align-items: center; }
  main { padding: 16px 22px 36px; max-width: 1100px; }
  #stage { position: relative; background: #000; border-radius: 12px; overflow: hidden; border: 1px solid #26314a; }
  #stage video { display: block; width: 100%; }
  #dm { position: absolute; inset: 0; pointer-events: none; }
  .row { display: flex; gap: 14px; align-items: center; margin-top: 10px; color: #8fa0b8; font-size: 13px; flex-wrap: wrap; }
  .chip { border: 1px solid #26314a; border-radius: 999px; padding: 3px 10px; }
  .err { color: #ff9b9b; }
  .ok { color: #5fe0b0; }
</style>
</head>
<body>
<header>
  <h1>bili-pull player</h1>
  <input id="target" placeholder="BV1GJ411x7h7 或 bilibili.com 视频链接" value="BV1GJ411x7h7">
  <button id="load">加载</button>
  <select id="page"></select>
  <button id="dmToggle">弹幕：开</button>
  <label>占屏
    <select id="occupancy">
      <option value="0.25">25%</option>
      <option value="0.5" selected>50%</option>
      <option value="0.75">75%</option>
      <option value="1">100%</option>
    </select>
  </label>
  <button id="dmReload">重载弹幕</button>
</header>
<main>
  <div id="stage">
    <video id="video" controls playsinline></video>
    <canvas id="dm"></canvas>
  </div>
  <div class="row">
    <span class="chip" id="status">待加载</span>
    <span class="chip" id="meta"></span>
    <span class="chip" id="dmCount">弹幕 0</span>
  </div>
</main>
<!-- dash.js is vendored and served by this process: a local player must not depend
     on a third-party CDN being reachable. BSD-3, see /vendor/dash.LICENSE.md -->
<script src="/vendor/dash.all.min.js"></script>
<script>
const assignLanes = ${allocator};

const $ = (id) => document.getElementById(id);
const video = $("video"), canvas = $("dm"), ctx = canvas.getContext("2d");

const FONT_STACK = 'SimHei, "Microsoft YaHei", "Microsoft JhengHei", Arial, Helvetica, sans-serif';
const BASE_FONT = 30;      // the reference client's size at its 360px-tall container
const REF_HEIGHT = 360;
const LANE_FACTOR = 1.35;  // row height as a multiple of the font size
const SCROLL_MS = 8000;    // a comment crosses the frame in eight seconds
const FIXED_MS = 4500;     // pinned comments stay for four and a half
const GAP = 12;

let dmOn = true;
let occupancy = 0.5;
let items = [];
let widths = [];
let layout = [];
let cid = 0, aid = 0, duration = 0;
let player = null;

function setStatus(text, cls) {
  const el = $("status");
  el.textContent = text;
  el.className = "chip" + (cls ? " " + cls : "");
}

function fontPx() {
  const height = canvas.clientHeight || REF_HEIGHT;
  return Math.max(16, Math.min(42, Math.round(BASE_FONT * height / REF_HEIGHT)));
}

function lanePx() {
  return Math.round(fontPx() * LANE_FACTOR);
}

function colourOf(value) {
  if (typeof value !== "number" || value <= 0 || value > 0xffffff) return "#ffffff";
  return "#" + value.toString(16).padStart(6, "0");
}

function resize() {
  const rect = video.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  canvas.style.width = rect.width + "px";
  canvas.style.height = rect.height + "px";
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  buildLayout();
}

function buildLayout() {
  if (items.length === 0) { layout = []; return; }
  const width = canvas.clientWidth || 640;
  const height = canvas.clientHeight || 360;
  const font = fontPx();
  ctx.font = font + "px " + FONT_STACK;

  const requests = [];
  widths = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const textWidth = Math.max(10, ctx.measureText(item.text).width);
    widths.push(textWidth);
    requests.push({
      index: index,
      timeMs: item.timeMs,
      width: textWidth,
      kind: item.mode === 4 ? "bottom" : item.mode === 5 ? "top" : "scroll",
    });
  }

  const laneCount = Math.max(1, Math.floor((height * occupancy) / lanePx()));
  layout = assignLanes(requests, {
    screenWidth: width,
    laneCount: laneCount,
    scrollDurationMs: SCROLL_MS,
    fixedDurationMs: FIXED_MS,
    gap: GAP,
  });
}

function draw() {
  requestAnimationFrame(draw);
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  ctx.clearRect(0, 0, width, height);
  if (!dmOn || items.length === 0 || layout.length === 0) return;

  const nowMs = video.currentTime * 1000;
  const font = fontPx();
  const lane = lanePx();
  ctx.font = font + "px " + FONT_STACK;
  ctx.textBaseline = "top";
  ctx.lineWidth = Math.max(1, Math.round(font / 14));
  ctx.strokeStyle = "rgba(0,0,0,0.92)";
  ctx.lineJoin = "round";

  for (let index = 0; index < items.length; index += 1) {
    const slot = layout[index];
    if (!slot || slot.lane < 0) continue;
    const age = nowMs - slot.startMs;
    if (age < 0 || age > slot.durationMs) continue;

    const item = items[index];
    const textWidth = widths[index] || 0;
    let x;
    let y;
    if (item.mode === 4) {
      x = (width - textWidth) / 2;
      y = height - (slot.lane + 1) * lane + (lane - font) / 2;
    } else if (item.mode === 5) {
      x = (width - textWidth) / 2;
      y = slot.lane * lane + (lane - font) / 2;
    } else {
      x = width - slot.speed * (age / 1000);
      y = slot.lane * lane + (lane - font) / 2;
    }

    ctx.strokeText(item.text, x, y);
    ctx.fillStyle = colourOf(item.color);
    ctx.fillText(item.text, x, y);
  }
}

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
  layout = [];
  $("dmCount").textContent = "弹幕 0";
  const segments = Math.min(20, Math.max(1, Math.ceil((duration || 600) / 360)));
  for (let index = 1; index <= segments; index += 1) {
    try {
      const response = await fetch("/api/danmaku?cid=" + cid + "&aid=" + aid + "&seg=" + index);
      const data = await response.json();
      if (data.ok) items = items.concat(data.items);
      else break;
    } catch (error) {
      break;
    }
  }
  items.sort((left, right) => left.timeMs - right.timeMs);
  $("dmCount").textContent = "弹幕 " + items.length;
  buildLayout();
  // Exposed for the headless check: the page is otherwise a black box.
  window.__dm = { items: items, layout: layout, widths: widths };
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
    resize();
    loadDanmaku().catch((error) => setStatus("弹幕加载失败: " + (error && error.message ? error.message : error), "err"));
  }, { once: true });
}

$("load").onclick = async () => {
  try {
    setStatus("解析中…");
    const list = await loadList($("target").value.trim());
    const first = list.pages[0];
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
  const button = $("dmToggle");
  button.textContent = dmOn ? "弹幕：开" : "弹幕：关";
  button.className = dmOn ? "" : "off";
};

$("occupancy").onchange = () => {
  occupancy = Number($("occupancy").value) || 0.5;
  buildLayout();
};

$("dmReload").onclick = () => {
  loadDanmaku().catch((error) => setStatus(String(error.message || error), "err"));
};

window.__dm = { items: [], layout: [], widths: [] };
window.addEventListener("resize", resize);
video.addEventListener("loadedmetadata", resize);
resize();
requestAnimationFrame(draw);
</script>
</body>
</html>`;
}
