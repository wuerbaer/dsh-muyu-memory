/**
 * 榜单.mjs —— 生活 / 工作 两条队列（各 30 条）
 *
 * 总分 = 分(0~100) + 新鲜度(0~20，每 15 天 -1)
 * 排序：总分高在前；被 `取代:` 指到的条目直接踢出。
 * 用法：
 *   全刷（首次或大改后）：刷新榜单({root, memoryDir, mode:"全刷"})
 *   增量（平时）：       刷新榜单({root, memoryDir, mode:"增量"})
 *     增量只把「榜单更新日之后」或「榜单里没有的标识」拿来跟榜尾比，能进就进。
 */
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";

const 星分 = { "★★★": 90, "★★": 75, "★": 60 };
const 属性加 = { 约定: 10, 教训: 10, 偏好: 5, 事实: 0, 进度: -10, 待办: 0 };
const 工作域 = new Set(["技术"]);
const 榜长 = 30;

const 是旧 = (s) => /[｜|]\s*(并入|过期|改正|闲置|旧|已过期|已完成)/.test(s);

function 目录(c) {
  return c.memoryDirPath || join(c.root, c.memoryDir || "记忆");
}

function 解析(c) {
  const dir = 目录(c);
  const rows = [];
  for (const f of readdirSync(dir).filter((x) => /^记忆-.*\.md$/.test(x))) {
    const lines = readFileSync(join(dir, f), "utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      const s = line.trim();
      if (!s.startsWith("- ")) return;
      const body = s.slice(2);
      if (是旧(body)) return;
      const dm = /[｜|]\s*(20\d\d-\d\d-\d\d)\s*[｜|]/.exec(body);
      if (!dm) return;
      const tm = /[（(]\s*(事实|进度|约定|教训|偏好|待办)\s*[｜|]/.exec(body);
      const dom = /[（(]\s*(?:事实|进度|约定|教训|偏好|待办)\s*[｜|]\s*([^｜|）)]+)/.exec(body);
      const idm = /标识[:：]\s*([^｜|）)\s]+)/.exec(body);
      const sm = /分[:：]\s*(\d{1,3})/.exec(body);
      const stars = body.includes("★★★") ? "★★★" : body.includes("★★") ? "★★" : body.includes("★") ? "★" : "";
      const type = tm ? tm[1] : "";
      // 规矩类不进榜：约定 / 教训 / 偏好 要么已经固化进铁律或人设卡，要么留在库里供检索
      if (type === "约定" || type === "教训" || type === "偏好") return;
      const base = sm
        ? Math.min(100, Number(sm[1]))
        : Math.min(100, Math.max(1, (星分[stars] ?? 25) + (属性加[type] ?? 0)));
      const day = dm[1];
      const days = Math.max(0, Math.floor((Date.now() - new Date(`${day}T00:00:00+08:00`).getTime()) / 86400000));
      // 低分掉得快、高分掉得慢；每天扣的分按当前分算
      const 日减 = Math.max(1, Math.round(10 / (1 + base / 10)));
      const total = Math.max(0, base - 日减 * days);
      rows.push({
        file: f, line: i + 1, day, id: idm ? idm[1] : body.slice(0, 12).replace(/[｜|]/g, " "),
        kind: 工作域.has(dom ? dom[1] : "") ? "工作" : "生活",
        dom: dom ? dom[1] : "",
        base, fresh: -(日减 * days), total,
        text: body.replace(/[（(][^（）()]*[）)]\s*$/, "").trim(),
      });
    });
  }
  // 被取代的标识 → 踢出
  const 死 = new Set();
  for (const r of rows) for (const m of r.text.matchAll(/取代[:：]\s*([^｜|）)\s]+)/g)) 死.add(m[1]);
  return rows.filter((r) => !死.has(r.id));
}

const 排序 = (a, b) => b.total - a.total;

// 生活榜配比：游戏进度分再高，也不能把生活挤成游戏日志。至少留 8 条非游戏。
const 生活保底 = 8;
function 配比(rows, kind) {
  const sorted = [...rows].sort(排序);
  if (kind !== "生活") return sorted.slice(0, 榜长);
  const 非游戏 = sorted.filter((r) => r.dom !== "游戏");
  const 游戏 = sorted.filter((r) => r.dom === "游戏");
  const 游戏上限 = Math.max(0, 榜长 - Math.min(生活保底, 非游戏.length));
  return [...非游戏.slice(0, 榜长), ...游戏.slice(0, 游戏上限)].sort(排序).slice(0, 榜长);
}

function 读榜(c) {
  const p = join(目录(c), "派生", "榜单.md");
  if (!existsSync(p)) return { p, 生活: [], 工作: [], 更新: "" };
  const txt = readFileSync(p, "utf8");
  const 更新 = (/更新：(\d{4}-\d\d-\d\d)/.exec(txt) || [])[1] || "";
  const 取 = (kind) => {
    const seg = txt.split(/^## /m).find((x) => x.startsWith(kind));
    if (!seg) return [];
    return seg.split("\n").filter((l) => l.startsWith("- ")).map((l) => {
      const [total, id, day, ...rest] = l.slice(2).split("｜");
      return { total: Number(total) || 0, id: (id || "").trim(), day: (day || "").trim(), text: (rest.join("｜") || "").trim() };
    });
  };
  return { p, 生活: 取("生活"), 工作: 取("工作"), 更新, txt };
}

function 写榜(c, 生活, 工作) {
  const 今天 = new Date().toISOString().slice(0, 10);
  const 行 = (arr) => arr.map((x) => `- ${Math.round(x.total)}｜${x.id}｜${x.day}｜${x.text.slice(0, 60)}`);
  const out = [
    "# 榜单", `> 更新：${今天} ｜ 总分 = 分 − 日减×天数；日减 = round(10÷(1+分/10))，低分掉得快 ｜ 每条 ${榜长} 条`,
    "", "## 生活", ...行(生活), "", "## 工作", ...行(工作), "",
  ].join("\n");
  const p = join(目录(c), "派生", "榜单.md");
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, out, "utf8");
  return p;
}

export function 刷新榜单(c, mode = "增量") {
  const 全部 = 解析(c);
  const 旧榜 = 读榜(c);
  if (mode === "全刷" || !旧榜.更新) {
    写榜(c, 配比(全部.filter((r) => r.kind === "生活"), "生活"),
      配比(全部.filter((r) => r.kind === "工作"), "工作"));
    return `全刷完成：生活 ${Math.min(榜长, 全部.filter((x) => x.kind === "生活").length)} 条、工作 ${Math.min(榜长, 全部.filter((x) => x.kind === "工作").length)} 条`;
  }
  // 增量：
  // ① 先按今天把榜内老条目的分数重算一遍（新鲜度是活的）
  // ② 再把榜外的新条目按分数往中间插
  const 索引 = new Map(全部.map((r) => [r.id, r]));
  const 结果 = { 生活: [], 工作: [] };
  for (const kind of ["生活", "工作"]) {
    结果[kind] = 旧榜[kind].map((x) => 索引.get(x.id) || x);
  }
  const 已在 = new Set([...旧榜.生活, ...旧榜.工作].map((x) => x.id));
  const 新条 = 全部.filter((r) => !已在.has(r.id));
  const 进了 = [];
  for (const kind of ["生活", "工作"]) {
    const 榜 = 结果[kind];
    for (const r of 新条.filter((x) => x.kind === kind)) {
      if (榜.length < 榜长) {
        榜.push(r);
        进了.push(`${r.id}(${Math.round(r.total)})`);
        continue;
      }
      if (r.total > Math.min(...榜.map((x) => x.total))) {
        榜.push(r);
        进了.push(`${r.id}(${Math.round(r.total)})`);
      }
    }
    结果[kind] = 配比(榜, kind);
  }
  写榜(c, 结果.生活, 结果.工作);
  return `增量完成：重算 ${旧榜.生活.length + 旧榜.工作.length} 条、比对新条 ${新条.length} 条，进榜 ${进了.length} 条${进了.length ? `（${进了.join("、")}）` : ""}`;
}
