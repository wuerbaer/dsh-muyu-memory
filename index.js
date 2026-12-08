/**
 * muyu-memory —— 沐雨的记忆（v0.1）
 *
 * 两件事：
 *   1. 每轮注入：规则 + 根索引（域/条数）+ 各域类目 + 最近三天日记标题 + 待复核，
 *      整体受 budgetBytes 约束，末尾自报用量。
 *   2. mem_recall：全库搜（记忆/ + 日记/ + 通用/），词表做同义扩展，
 *      返回 文件:行号 + 原话片段 + 证据状态；mem_index 打印索引全貌。
 *
 * 设计约束（和主人定的）：
 *   - 域只决定索引怎么排，不限制检索范围：recall 一律全库。
 *   - 类目名由人写（记忆文件里的 ## 标题），插件只数条目，不猜。
 *   - 查不到就报「未命中」，不说「没这回事」。
 */
import { readFileSync, readdirSync, statSync, existsSync, writeFileSync, copyFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join, basename, isAbsolute, extname } from "node:path";
import { homedir } from "node:os";
import { 刷新榜单 } from "./ranking.mjs";

const name = "muyu-memory";
const inject = ["systemPrompt", "tools"];

// 记忆根目录：配置 > 环境变量 MUYU_MEMORY_HOME > 用户目录下的默认位置。
// 12-08 改成通用默认值，之前写死 F:\Users\DSH SPEEK，别人装上会找不到目录；
// 本机仍然由 profile 的 cordis.patch.yml 传 root 覆盖，行为不变。
const DEFAULT_ROOT = process.env.MUYU_MEMORY_HOME || join(homedir(), ".dsh", "muyu-memory");

const DEFAULTS = {
  root: DEFAULT_ROOT,
  memoryDir: "记忆",
  diaryDir: "日记",
  commonsDir: "通用",
  rawDir: "原始对话",
  timelineDir: "时间线",
  cardFile: "人设卡.md",
  budgetBytes: 1500,
  recallHits: 3,
  cardInjection: "system",
  cardMemoryFile: "记忆卡.md",
  // 每次落盘后自动 git 提交（12-06 主人要求：以前说「用 git 起来」但从没落地）
  autoGit: true,
};

const RULE_TEXT = [
  "[记忆规则]",
  "说话两档：干活讲步骤和坑，闲聊一句到四行。",
  "问题里有人名、地名、日期，或「以前/上次/那次/我们说过」，先 mem_recall 再答，查不到就说查不到。",
  "答完自检：这条事实能给出 文件:行 吗？给不出就是眼熟、不是记得，回去查。",
  "值得记的当场写进记忆文件，一天 2~5 条；同一标识就地改，旧值进取代记录。",
  "踩坑、被纠正、他定的规矩，当场就写，不占上面那个数，别等他说。",
  "行事风格写人设卡或铁律，别进记忆条目。",
  "每条底下带一行 回：来源（日记/…:行 或 原始对话/….txt:行）。",
  "写新条目顺手标「关:相关标识」（最多两个），没关系的就别标。",
].join("\n");

/**
 * 规则外置：`记忆/规则.md` 存在且非空时用它，否则退回内置那份。
 * 让改规则变成改文件，不用改代码、不用重启。
 */
function readRules(cfg) {
  const file = join(cfg.memoryDirPath, "规则.md");
  const text = safeRead(file);
  if (!text) return RULE_TEXT;
  const body = text
    .split(/\r?\n/)
    .filter((line) => !/^#/.test(line.trim()))
    .join("\n")
    .trim();
  return body ? `[记忆规则]\n${body}` : RULE_TEXT;
}

function safeRead(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function listMarkdown(dir) {
  try {
    return readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith(".md"))
      .sort()
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

/** 原始对话是 .txt，和记忆/日记的 .md 分开列 */
function listTranscripts(dir) {
  try {
    return readdirSync(dir)
      .filter((f) => /\.(txt|md)$/i.test(f))
      .sort()
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

function byteLen(s) {
  return Buffer.byteLength(s, "utf8");
}

const DOMAIN_FILE = /^记忆[-_]?/;
const NOT_DOMAIN = /取代记录|复核表|词表|迁移报告|索引|README/i;

/**
 * 「不再采信」的三种标记，含义分开（12-02 起）：
 *   ｜并入 —— 内容搬到人设卡/规则里了，这里只留痕
 *   ｜过期 —— 当时对、现在不对（世界变了）
 *   ｜改正 —— 当初就记错了
 * 兼容老的 `｜旧`（等同过期）、`｜已完成`、`过期:YYYY-MM-DD`。
 * 这三种都不进索引计数、recall 降权，但仍查得到——翻账要用。
 */
const STALE_TAG = /[｜|]\s*(并入|过期|改正|闲置(?:[:：]\d{4}-\d{2}-\d{2})?|旧|已过期|已完成)\s*(?=[｜|）)\s]|$)/;
const STALE_DATE = /过期[:：]\s*(\d{4}-\d{2}-\d{2})/;
const TAG_ALIAS = { 旧: "过期", 已过期: "过期", 已完成: "过期" };
function staleTag(line, today) {
  const m = STALE_TAG.exec(line);
  if (m) return TAG_ALIAS[m[1]] || m[1];
  const d = STALE_DATE.exec(line);
  if (d && d[1] < today) return "过期";
  return null;
}
function isStale(line, today) {
  return Boolean(staleTag(line, today));
}

/** 记忆文件 → { domain, categories:[{title,count,stale}], total } */
function readMemoryTree(memoryDir) {
  const out = [];
  const today = new Date().toISOString().slice(0, 10);
  for (const file of listMarkdown(memoryDir)) {
    const stem = basename(file, ".md");
    // 只把「记忆-<域>.md」当域文件；取代记录/复核表/词表这些是辅助档，不进索引
    if (!DOMAIN_FILE.test(stem) || NOT_DOMAIN.test(stem)) continue;
    const text = safeRead(file);
    if (text === null) continue;
    const domain = stem.replace(DOMAIN_FILE, "");
    const categories = [];
    let current = null;
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim();
      if (s.startsWith("## ")) {
        current = { title: s.slice(3).trim(), count: 0, stale: 0 };
        categories.push(current);
      } else if (s.startsWith("- ") && current) {
        if (isStale(s, today)) current.stale += 1;
        else current.count += 1;
      }
    }
    const kept = categories.filter((c) => c.count > 0 || c.stale > 0);
    const total = kept.reduce((n, c) => n + c.count, 0);
    const stale = kept.reduce((n, c) => n + c.stale, 0);
    if (total > 0 || stale > 0) out.push({ domain, categories: kept, total, stale });
  }
  return out;
}

/** 最近 N 天日记的标题（取 ## 或首行），标题截短，整行有上限 */
function recentDiaryTitles(diaryDir, days = 3) {
  const files = listMarkdown(diaryDir).sort();
  return files.slice(-days).map((file) => {
    const text = safeRead(file) || "";
    const heads = text
      .split(/\r?\n/)
      .filter((l) => l.trim().startsWith("## "))
      .map((l) => l.trim().slice(3).trim())
      .slice(0, 2)
      .map((h) => h.slice(0, 12));
    const date = basename(file, ".md").replace(/^\D+/, "");
    let line = heads.length ? `${date} ${heads.join("、")}` : `${date}`;
    if (line.length > 30) line = line.slice(0, 29) + "…";
    return line;
  });
}

/** 通用层：每个域几条 */
/**
 * 近况：最近 N 天写进记忆的条目，按星级和时间排。
 * ★ 可以打 1~3 颗，星级高的先上；永远给「没打星」的留一个位置。
 */
function recentEvents(cfg, days = 7, max = 6) {
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - (days - 1) * 86400000).toISOString().slice(0, 10);
  const rows = [];
  for (const file of listMarkdown(cfg.memoryDirPath)) {
    const name = basename(file);
    if (NOT_DOMAIN.test(name) || THESAURUS_FILE.test(name)) continue;
    const text = safeRead(file);
    if (!text) continue;
    for (const raw of text.split(/\r?\n/)) {
      const s = raw.trim();
      if (!s.startsWith("- ")) continue;
      const d = /[｜|]\s*(20\d{2}-\d{2}-\d{2})/.exec(s);
      if (!d) continue;
      const date = d[1];
      if (date < from || date > todayStr) continue;
      const stars = (s.match(/★{1,3}/) || [""])[0].length;
      const idm = /标识[:：]\s*([^｜|）)\s]+)/.exec(s);
      rows.push({ date, stars, id: idm ? idm[1] : "" });
    }
  }
  if (!rows.length) return [];
  const dayMs = 86400000;
  // 配额：★ 不限；★★ 一天一条；★★★ 一天一条。超了只留先出现的那条。
  const quota = new Set();
  const kept = [];
  for (const r of rows) {
    if (r.stars >= 2) {
      const key = `${r.date}|${r.stars}`;
      if (quota.has(key)) continue;
      quota.add(key);
    }
    kept.push(r);
  }
  rows.length = 0;
  rows.push(...kept);
  for (const r of rows) {
    const d = Math.max(0, Math.round((now.getTime() - new Date(r.date + "T00:00:00Z").getTime()) / dayMs));
    // 星级最多降一颗：
    //   ★★ 过两天降成 ★；★★★ 过四天降成 ★★，之后不再降
    let eff;
    if (r.stars >= 3) eff = d >= 4 ? 2 : 3;
    else if (r.stars === 2) eff = d >= 2 ? 1 : 2;
    else eff = 1;
    r.eff = eff;
  }
  // 有星的一律排在无星前面；同档内日期新的优先；不够 6 段就用无星的补齐
  const starred = rows.filter((r) => r.stars > 0);
  starred.sort((a, b) => b.eff - a.eff || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const plain = rows.filter((r) => r.stars === 0).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const picked = starred.slice(0, max);
  for (const r of plain) {
    if (picked.length >= max) break;
    picked.push(r);
  }
  return picked.map((r) => `${r.date.slice(5)}${r.stars ? " " + "★".repeat(r.stars) : ""} ${(r.id || "记录").slice(0, 14)}`);
}

function readCommons(commonsDir) {
  const out = [];
  for (const file of listMarkdown(commonsDir)) {
    const text = safeRead(file) || "";
    const n = text.split(/\r?\n/).filter((l) => l.trim().startsWith("- ")).length;
    if (n > 0) out.push({ domain: basename(file, ".md"), count: n });
  }
  return out;
}

/** 到期复核：条目里写着「复核:YYYY-MM-DD」且已过期 */
function dueReviews(memoryDir) {
  const today = new Date().toISOString().slice(0, 10);
  const due = [];
  for (const file of listMarkdown(memoryDir)) {
    const text = safeRead(file) || "";
    for (const line of text.split(/\r?\n/)) {
      const m = /复核[:：]\s*(\d{4}-\d{2}-\d{2})/.exec(line);
      if (m && m[1] <= today) due.push(`${basename(file, ".md")}：${line.trim().slice(2, 40)}`);
    }
  }
  return due;
}

/** 铁律：人工写在 记忆/铁律.md 里的几条硬规矩，每轮置顶注入 */
function readPinned(memoryDir) {
  const text = safeRead(join(memoryDir, "铁律.md"));
  if (!text) return [];
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2).trim())
    .filter(Boolean)
    .slice(0, 6);
}

/** 词表 → 同义扩展表：词 → 别名集合 */
function readThesaurus(memoryDir, root) {
  const candidates = [join(memoryDir, "派生", "词表.md"), join(memoryDir, "词表.md"), join(root, "词表.md")];
  const text = candidates.map(safeRead).find((t) => t !== null);
  const map = new Map();
  if (!text) return map;
  const add = (term, aliases) => {
    const key = term.trim();
    if (!key) return;
    const set = map.get(key) ?? new Set([key]);
    for (const a of aliases) {
      const v = String(a).trim();
      if (v) set.add(v);
    }
    map.set(key, set);
  };
  for (const line of text.split(/\r?\n/)) {
    // - `鼠标`（= 鼠标侧键 / 侧键 / 键码5）
    const m = /^\s*-\s*`([^`]+)`\s*（=\s*([^）]+)）/.exec(line);
    if (m) {
      add(m[1], m[2].split("/"));
      continue;
    }
    // - 上位：`外设`（= 输入输出设备 / 硬件外设）
    const m2 = /^\s*-\s*上位：`([^`]+)`\s*（=\s*([^）]+)）/.exec(line);
    if (m2) add(m2[1], m2[2].split("/"));
  }
  return map;
}

/** 查询 → 检索词集合（含同义扩展） */
function expandQuery(query, thesaurus) {
  const raw = String(query ?? "")
    .split(/[\s,，。、／/]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const terms = new Set(raw);
  for (const token of raw) {
    const direct = thesaurus.get(token);
    if (direct) for (const v of direct) terms.add(v);
    // 整句没空格时（「我几点睡」），要认得出里面的「几点睡」
    let 命中 = 0;
    for (const [key, aliases] of thesaurus) {
      if (命中 >= 2) break;
      const 中 = aliases.has(token) || [...aliases].some((a) => a.length >= 2 && token.includes(a)) || token.includes(key);
      if (!中) continue;
      命中 += 1;
      terms.add(key);
      for (const v of aliases) terms.add(v);
    }
  }
  return [...terms];
}

/** 词表是「词表」，不是记忆；检索时直接跳过，别拿定义行占证据行 */
const THESAURUS_FILE = /^词表\.md$/i;

/** 长词拆成相邻两字块，用来对付「星汐绑定」这种连写词 */
function cjkBigrams(token) {
  const chars = [...token];
  const out = [];
  for (let i = 0; i + 1 < chars.length; i += 1) {
    if (/[\u4e00-\u9fff]/.test(chars[i]) && /[\u4e00-\u9fff]/.test(chars[i + 1])) {
      out.push(chars[i] + chars[i + 1]);
    }
  }
  return out;
}

/** 关系层：从记忆条目里读 `关:标识A,标识B` / `取代:旧标识`，一次性建内存表 */
function readRelations(cfg) {
  const byId = new Map();
  const links = new Map();
  const supersededBy = new Map();
  const bySource = new Map();
  const link = (a, b) => {
    if (!links.has(a)) links.set(a, new Set());
    links.get(a).add(b);
    if (!links.has(b)) links.set(b, new Set());
    links.get(b).add(a);
  };
  for (const file of listMarkdown(cfg.memoryDirPath)) {
    const name = basename(file);
    if (NOT_DOMAIN.test(name) || THESAURUS_FILE.test(name)) continue;
    const text = safeRead(file);
    if (text === null) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const idm = /标识[:：]\s*([^｜|）)\s]+)/.exec(line);
      if (!idm) continue;
      const id = idm[1];
      byId.set(id, {
        file: file.slice(cfg.root.length).replace(/^[\\/]/, ""),
        line: i + 1,
        text: line.trim(),
      });
      const rel = /关[:：]\s*([^｜|）)]+)/.exec(line);
      if (rel) {
        for (const o of rel[1].split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean)) {
          if (o !== id) link(id, o);
        }
      }
      const sup = /取代[:：]\s*([^｜|）)\s]+)/.exec(line);
      if (sup && sup[1] !== id) {
        supersededBy.set(sup[1], id);
        link(id, sup[1]);
      }
      // 来源反查：下几行里的 `回：日记/2026-11-29.md:5` → 那天出过哪些条目
      for (let k = i + 1; k < Math.min(i + 3, lines.length); k += 1) {
        const sr = /回[:：]\s*([^\s，,；;]+)/.exec(lines[k]);
        if (!sr) continue;
        const srcFile = sr[1].replace(/:\d+(?:-\d+)?$/, "").replace(/\\/g, "/");
        if (!/\.(md|txt)$/i.test(srcFile)) break;
        if (!bySource.has(srcFile)) bySource.set(srcFile, new Set());
        bySource.get(srcFile).add(id);
        break;
      }
    }
  }
  return { byId, links, supersededBy, bySource };
}

/** 疑问词/虚词：命中它们几乎不说明问题（「几个」能撞到任何一条带数字的旧条目） */
const WEAK_WORDS = new Set([
  "几个", "多少", "什么", "什么时候", "哪", "哪里", "哪儿", "怎么", "为什么", "谁",
  "吗", "呢", "是不是", "要不要", "还有", "一下", "现在", "时候", "哪个",
]);
/** 最长公共子串（限长）+ 它在问句里的位置：问句开头的词通常才是主语 */
function 最长公共(a, b) {
  const x = a.slice(0, 40);
  const y = b.slice(0, 120);
  let best = 0;
  let at = 0;
  let prev = new Array(y.length + 1).fill(0);
  for (let i = 1; i <= x.length; i += 1) {
    const cur = new Array(y.length + 1).fill(0);
    for (let j = 1; j <= y.length; j += 1) {
      if (x[i - 1] === y[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) {
          best = cur[j];
          at = i - cur[j];
        }
      }
    }
    prev = cur;
  }
  return { len: best, at };
}

/** 短时缓存：同一轮里预取 + 自己 recall 常常问同一句，60 秒内直接复用结果 */
const SEARCH_CACHE = new Map();
const SEARCH_TTL = 60_000;

/** 全库检索：记忆 + 日记 + 通用（两档：整词命中优先，拆词兜底） */
function searchAll(cfg, query, limit) {
  const cacheKey = `${cfg.memoryDirPath}|${limit}|${query}`;
  const cached = SEARCH_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < SEARCH_TTL) return cached.value;
  if (SEARCH_CACHE.size > 200) SEARCH_CACHE.clear();
  const value = searchAllUncached(cfg, query, limit);
  SEARCH_CACHE.set(cacheKey, { at: Date.now(), value });
  return value;
}

function searchAllUncached(cfg, query, limit) {
  const thesaurus = readThesaurus(cfg.memoryDirPath, cfg.root);
  const terms = expandQuery(query, thesaurus);
  // 拆词只拆**用户原话**里的长词，派生出来的别名不拆（不然会出现「柄侧」这种乱块）
  const rawTokens = String(query ?? "")
    .split(/[\s,，。、／/]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  // 查询里直接出现的类目名，也算原话命中（否则「异环什么时候更新」认不出「异环」）
  for (const d of readMemoryTree(cfg.memoryDirPath)) {
    for (const c of d.categories) {
      const title = String(c.title).replace(/（[^）]*）/g, "").trim();
      if (title.length >= 2 && String(query ?? "").includes(title) && !rawTokens.includes(title)) {
        rawTokens.push(title);
        for (const t of expandQuery(title, thesaurus)) if (!terms.includes(t)) terms.push(t);
      }
    }
  }
  // 拆词用的两字块，先把虚词块去掉：不然「我喜欢什么颜色的车」会靠「喜欢/什么」撞出一堆无关日记
  const 虚词块 = new Set([
    "什么", "多少", "几个", "哪里", "哪儿", "哪个", "怎么", "为什", "么时", "时候",
    "现在", "还有", "一下", "要不", "是不", "不要", "喜欢", "我喜", "欢什",
  ]);
  const weakTerms = [...new Set(rawTokens.filter((t) => [...t].length >= 3).flatMap(cjkBigrams))]
    .filter((g) => !terms.includes(g) && !虚词块.has(g));
  // 查日期时，把那一天的日记/原文直接顶上来（不然会被一堆「写于 那天」的记忆条目挤掉）
  const q = String(query ?? "");
  const fullDate = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(q);
  const shortDate = /(?:^|[^\d])(\d{1,2})-(\d{1,2})(?![-\d])/.exec(q);
  const pad = (n) => String(n).padStart(2, "0");
  const dayStem = fullDate
    ? `${fullDate[1]}-${pad(fullDate[2])}-${pad(fullDate[3])}`
    : shortDate
      ? `-${pad(shortDate[1])}-${pad(shortDate[2])}`
      : "";
  const isDayFile = (file) => {
    if (!dayStem) return false;
    const stem = basename(file, extname(file));
    return dayStem.startsWith("-") ? stem.endsWith(dayStem) : stem === dayStem;
  };
  // 池子按优先级排：记忆/日记/通用 是整理过的，原始对话是没整理的原文，排在最后兜底
  const pools = [
    { dir: cfg.memoryDirPath, rank: 0, files: listMarkdown, label: "记忆" },
    { dir: cfg.diaryDirPath, rank: 0, files: listMarkdown, label: "日记" },
    { dir: cfg.commonsDirPath, rank: 0, files: listMarkdown, label: "通用" },
    // 记忆卡：只收 `- ` 条目行，排在正牌条目后面（rank 1），免得抢位置
    { dir: cfg.cardMemoryPath, rank: 1, files: (p) => (p && existsSync(p) ? [p] : []), label: "记忆卡" },
    { dir: cfg.rawDirPath, rank: 2, files: listTranscripts, label: "原始对话" },
    // 时间线只收「月合并」文件（YYYY-MM.md）：记不清日期时靠它找到"哪天在做 X"。
    // 日文件不进池，避免文件按天攒起来拖慢检索。
    {
      dir: cfg.timelineDirPath,
      rank: 1,
      files: (p) => (p && existsSync(p) ? listMarkdown(p).filter((f) => /^\d{4}-\d{2}\.md$/.test(basename(f))) : []),
      label: "时间线",
    },
  ];
  const strongHits = [];
  const weakHits = [];
  const hitFiles = new Set();
  // 问「哪天/什么时候/上次」时，时间线（月合并）才是答案，给它加权顶上来。
  // 但问的是「什么时候上线/发布」这种将来或外部事件时不算——那时要的是条目不是工作日志。
  const 问未来 = /(上线|发布|更新|上市|什么时候上|下次|以后|明天|下周|啥时候开)/.test(String(query ?? ""));
  const 问何时 = !问未来 && /(哪天|什么时候|几号|哪一天|哪次|上次|之前|那阵)/.test(String(query ?? ""));
  const today = new Date().toISOString().slice(0, 10);
  for (const pool of pools) {
    if (!pool.dir) continue;
    for (const file of pool.files(pool.dir)) {
      if (THESAURUS_FILE.test(basename(file))) continue;
      // 复核表是清单不是知识，进检索池只会把真内容挤下去
      if (/复核表\.md$/.test(basename(file))) continue;
      // 榜单是派生品（条目原文的副本），搜它等于把同一条记忆算两遍
      if (/^榜单\.md$/.test(basename(file))) continue;
      // 下划线开头的都是临时/中间文件
      if (/^_/.test(basename(file))) continue;
      const text = safeRead(file);
      if (text === null) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (!line.trim()) continue;
        // 记忆卡只认条目行（`- ` 或 `1. ` 这种），标题和正文不进检索
        if (pool.label === "记忆卡" && !/^(- |\d+\. |##+ )/.test(line.trim())) continue;
        const base = {
          file: file.slice(cfg.root.length).replace(/^[\\/]/, ""),
          line: i + 1,
          text: line.trim(),
          pool: pool.rank,
        };
        let score = 0;
        let matched = 0;
        let exact = 0;
        for (const term of terms) {
          if (term && line.includes(term)) {
            const 弱 = WEAK_WORDS.has(term);
            score += 弱 ? 1 : 2;
            matched += 1;
            // 原话命中：词出现在问句字符串里就算（整句中文没被切成词时，靠这个认「星汐」这种名词）
            if (!弱 && (rawTokens.includes(term) || String(query ?? "").includes(term))) exact += 1;
          }
        }
        // 一点原话都没沾、全靠同义词扩展命中的，降一档：别压过真正说到点上的条目
        if (score && exact === 0 && !/^##\s/.test(line.trim())) score -= 3;
        if (score) {
          // 类目/标识行加分：更可能是这条记忆的骨架
          // 类目行只回到 1 分：两阶段检索负责「按类目定位」，不靠加权硬顶
          if (/^##\s/.test(line.trim())) score += 1;
          if (/标识[:：]/.test(line)) score += 1;
          // 查的是某一天，那天的日记/原文优先
          if (isDayFile(file)) score += 4;
          // 问「哪天」时，时间线的月合并行才是答案
          if (问何时 && pool.label === "时间线") score += 5;
          // 取代记录 / 复核表是辅助档，真记忆优先
          if (/取代记录\.md$|复核表\.md$/.test(file)) score -= 1;
          // 标了「旧」的降权，但还留着——过时的东西也可能要翻
          const tag = staleTag(line, today);
          const stale = Boolean(tag);
          if (stale) score -= 2;
          // 问「哪天」时，时间线要跟正式条目同池竞争（否则永远排后面）
          const 命中池 = 问何时 && pool.label === "时间线" ? 0 : base.pool;
          strongHits.push({ ...base, pool: 命中池, score, matched, exact, tier: 0, stale, tag });
          hitFiles.add(file);
          continue;
        }
        // 拆词兜底：同一条里至少沾到两个两字块才算，免得单块乱撞。
        // 短问句放宽到单块，但只放整理过的 记忆/，原始对话不算（否则「量子咖啡机」能撞到别处的「量子」）
        let weakMatched = 0;
        for (const g of weakTerms) if (g && line.includes(g)) weakMatched += 1;
        const 在记忆里 = /^记忆[\\/]/.test(base.file);
        if (weakMatched >= 2 || (weakMatched === 1 && q.length <= 10 && 在记忆里)) {
          // 整句中文对不上时靠这个定序：连续重合越长、越靠问句开头，越像在说同一件事
          const lc = 最长公共(q, line);
          let 分 = weakMatched + Math.max(0, lc.len - 2) + (lc.len >= 3 && lc.at <= 1 ? 2 : 0);
          const 是时间线 = pool.label === "时间线";
          if (是时间线 && 问何时) 分 += 5;
          weakHits.push({
            ...base,
            pool: 是时间线 && 问何时 ? 0 : base.pool,
            score: 分,
            matched: weakMatched,
            exact: 1,
            tier: 1,
            stale: false,
            tag: null,
          });
          hitFiles.add(file);
        }
      }
    }
  }
  // 问某一天时，那天日记的文件头也递一条（正文里没写日期就搜不到它）
  if (dayStem) {
    for (const pool of pools) {
      if (pool.label !== "日记" || !pool.dir) continue;
      for (const file of pool.files(pool.dir)) {
        if (!isDayFile(file) || hitFiles.has(file)) continue;
        const text = safeRead(file);
        if (text === null) continue;
        const lines = text.split(/\r?\n/);
        const idx = lines.findIndex((l) => l.trim());
        if (idx < 0) continue;
        strongHits.push({
          file: file.slice(cfg.root.length).replace(/^[\\/]/, ""),
          line: idx + 1,
          text: lines[idx].trim(),
          pool: pool.rank,
          score: 4,
          matched: 1,
          exact: 1,
          tier: 0,
        });
      }
    }
  }
  const hits = [...strongHits, ...weakHits];
  // 时间线只在「问句里带日期」时才读，而且按文件名直接打开那一天——
  // 文件按天攒，几年也不会变慢（12-04 定：不进全库扫描的池子）。
  if (dayStem) {
    const 日期 = dayStem.startsWith("-") ? dayStem.slice(1) : dayStem;
    const 月补 = /^(\d{2})-(\d{2})$/.exec(日期);
    const 全日期 = 月补 ? `${new Date().getFullYear()}-${月补[1]}-${月补[2]}` : 日期;
    const tl = join(cfg.root, "时间线", 全日期 + ".md");
    if (existsSync(tl)) {
      const txt = safeRead(tl) || "";
      let n = 0;
      txt.split(/\r?\n/).forEach((line, i) => {
        if (n >= 3) return;
        if (!line.trim() || line.trim().startsWith("#")) return;
        if (!line.includes("｜")) return;
        hits.push({
          file: `时间线/${全日期}.md`,
          line: i + 1,
          text: line.trim(),
          pool: 0,
          score: 8,
          matched: 1,
          exact: 0,
          tier: 0,
        });
        n += 1;
      });
    }
  }
  const 行日期 = (h) => {
    const m = /[｜|]\s*(20\d{2}-\d{2}-\d{2})/.exec(h.text || "");
    return m ? m[1] : "";
  };
  hits.sort(
    (a, b) =>
      a.pool - b.pool ||
      a.tier - b.tier ||
      b.score - a.score ||
      (行日期(a) < 行日期(b) ? 1 : 行日期(a) > 行日期(b) ? -1 : 0) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );
  const top = hits.slice(0, limit);
  // 关系扩散：顺着 `关:` / `取代:` 走两跳。第一跳最多 3 条，第二跳从第一跳的节点再走，
  // 每跳限 3、总量限 5（12-03 晚：只走一跳时链尾的关系永远捡不到）。
  const rel = readRelations(cfg);
  const have = new Set(hits.map((h) => `${h.file}:${h.line}`));
  const extra = [];
  const walk = (ids, via, depth) => {
    const outs = new Set();
    for (const id of ids) {
      for (const o of rel.links.get(id) || []) outs.add(o);
      if (rel.supersededBy.has(id)) outs.add(rel.supersededBy.get(id));
    }
    let added = 0;
    const nextIds = [];
    for (const oid of outs) {
      const t = rel.byId.get(oid);
      if (!t) continue;
      nextIds.push(oid);
      const key = `${t.file}:${t.line}`;
      if (have.has(key)) continue;
      have.add(key);
      extra.push({
        ...t,
        pool: 0,
        score: depth === 1 ? 1 : 0.5,
        matched: 1,
        exact: 0,
        tier: 2,
        stale: isStale(t.text, today),
        tag: staleTag(t.text, today),
        via: depth === 1 ? via : `${via} → ${oid}`,
      });
      added += 1;
      if (extra.length >= 5 || added >= 3) break;
    }
    return nextIds;
  };
  const hop1 = [];
  for (const h of top) {
    const idm = /标识[:：]\s*([^｜|）)\s]+)/.exec(h.text);
    if (!idm) continue;
    hop1.push(idm[1]);
  }
  const 一跳目标 = walk(hop1, hop1[0] || "", 1);
  if (extra.length < 5) walk(一跳目标, hop1[0] || "", 2);
  // 两阶段：先在「记忆/」里找命中的类目（原话命中优先于同义词命中），
  // 再在这一组里按词面排序，取头几条放到最前面。类目粗也不会一次吐一堆。
  const catExtra = [];
  const listedKeys = new Set([...top, ...extra].map((h) => `${h.file}:${h.line}`));
  const rawSet = new Set(rawTokens);
  const cats = [];
  for (const file of listMarkdown(cfg.memoryDirPath)) {
    const name = basename(file);
    if (NOT_DOMAIN.test(name) || THESAURUS_FILE.test(name)) continue;
    const text = safeRead(file);
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const s = lines[i];
      if (!/^##\s/.test(s.trim())) continue;
      const title = s.trim().replace(/^##\s*/, "");
      let rawHit = 0;
      let otherHit = 0;
      let longHit = 0;
      for (const term of terms) {
        if (!term || !title.includes(term)) continue;
        if (rawSet.has(term)) rawHit += 1;
        else otherHit += 1;
        if (term.length >= 3) longHit = 1;
      }
      if (!rawHit && !otherHit) continue;
      cats.push({
        file,
        rel: file.slice(cfg.root.length).replace(/^[\\/]/, ""),
        title,
        start: i,
        // 3 字以上的词本身够具体（如「代茶饮」），连写句子里也算得上一分
        score: rawHit * 2 + otherHit + longHit,
      });
    }
  }
  cats.sort((a, b) => b.score - a.score);
  const limitedCats = cats.filter((c) => c.score >= 2).slice(0, 2);
  for (const cat of limitedCats) {
    if (catExtra.length >= 3) break;
    const text = safeRead(cat.file);
    if (!text) continue;
    const ls = text.split(/\r?\n/);
    const rows = [];
    for (let i = cat.start + 1; i < ls.length; i += 1) {
      const s = ls[i];
      if (/^##\s/.test(s.trim())) break;
      if (!s.trim().startsWith("- ")) continue;
      let score = 0;
      for (const term of terms) if (term && s.includes(term)) score += 2;
      // 原话里的词（版本号、人名…）权重更高，否则「异环 1.6」会先跳出一条只沾「异环」的邻居
      if ([...rawSet].some((x) => x && s.includes(x))) score += 3;
      if (/标识[:：]/.test(s)) score += 1;
      const dm = /[｜|]\s*(20\d{2}-\d{2}-\d{2})/.exec(s);
      rows.push({ line: i + 1, text: s.trim(), score, date: dm ? dm[1] : "" });
    }
    // 同分看日期，新的优先；再同就按文件顺序（稳定排序）
    rows.sort((a, b) => b.score - a.score || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    let n = 0;
    for (const r of rows) {
      if (catExtra.length >= 3 || n >= 2) break;
      const key = `${cat.rel}:${r.line}`;
      if (listedKeys.has(key)) continue;
      listedKeys.add(key);
      catExtra.push({
        file: cat.rel,
        line: r.line,
        text: r.text,
        pool: 0,
        score: Math.max(r.score, 1),
        matched: 1,
        exact: 1,
        tier: 2,
        stale: isStale(r.text, today),
        tag: staleTag(r.text, today),
        via: `${cat.title}（类目）`,
      });
      n += 1;
    }
  }
  // 待核：跟话题走的条目（不给日期）。每次检索都看一眼，话题对上了就附在最后。
  const pending = [];
  const seenPending = new Set();
  for (const file of listMarkdown(cfg.memoryDirPath)) {
    const name = basename(file);
    if (NOT_DOMAIN.test(name) || THESAURUS_FILE.test(name)) continue;
    const text = safeRead(file);
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const m = /待核[:：]\s*([^｜|）)]+)/.exec(line);
      if (!m) continue;
      const topics = m[1].split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean);
      const qtext = String(query ?? "");
      if (!topics.some((t) => qtext.includes(t) || terms.some((x) => x && (t.includes(x) || x.includes(t))))) continue;
      const key = `${file}:${i}`;
      if (seenPending.has(key)) continue;
      seenPending.add(key);
      pending.push({
        file: file.slice(cfg.root.length).replace(/^[\\/]/, ""),
        line: i + 1,
        text: line.trim(),
        topics,
      });
      if (pending.length >= 2) break;
    }
    if (pending.length >= 2) break;
  }
  const listed = [...top, ...extra, ...catExtra];
  // 关系背景：先看「我们之间有什么约定/偏好」，再看内容命中。
  // 12-03 晚按 BV12k1CzaEK3 改的顺序：约定类条目不参与排序，只做背景提示。
  let background = null;
  {
    let best = null;
    for (const file of listMarkdown(cfg.memoryDirPath)) {
      const name = basename(file);
      if (NOT_DOMAIN.test(name) || THESAURUS_FILE.test(name)) continue;
      const text = safeRead(file);
      if (!text) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const s = lines[i];
        if (!s.trim().startsWith("- ")) continue;
        if (!/[（(]\s*(约定|偏好)\s*[｜|]/.test(s)) continue;
        let sc = 0;
        for (const term of terms) if (term && s.includes(term)) sc += rawSet.has(term) ? 2 : 1;
        if (sc < 2) continue;
        if (!best || sc > best.sc) {
          best = { sc, file: file.slice(cfg.root.length).replace(/^[\\/]/, ""), line: i + 1, text: s.trim(), tag: staleTag(s, today) };
        }
      }
    }
    if (best) background = best;
  }
  let status;
  if (top.length === 0) status = "未命中（档案里没有）";
  else if (top[0].tier === 1) status = "拆词命中（整词没对上，按两字块拼的，需核对原话）";
  else if (top[0].score >= 4 || top[0].matched >= 2 || top[0].exact >= 1) status = "命中";
  else status = "弱命中（只沾到几个词，需核对原话）";
  // 通用层：每个条目底下都要带同一域/同一类目的通用常识——查游戏时顺便看游戏底下的通用。
  // 12-04 主人指认：原来只把 通用/ 当独立池子搜，不是他当初要的挂法。
  const commons = [];
  {
    const 首条 = top[0];
    if (首条) {
      const 域文件 = basename(首条.file || "").replace(/^记忆-/, "").replace(/\.md$/, "");
      const 域名 = 域文件.replace(/[（(].*?[）)]/g, "").trim();
      const 通用文件 = 域名 ? join(cfg.commonsDirPath, 域名 + ".md") : "";
      const txt = 通用文件 && existsSync(通用文件) ? safeRead(通用文件) : null;
      if (txt) {
        // 命中行所在的类目（往上找最近的 ##）
        let 类目 = "";
        const 命中文件 = join(cfg.root, 首条.file);
        const 行们 = safeRead(命中文件)?.split(/\r?\n/) || [];
        for (let i = Math.min(首条.line - 1, 行们.length - 1); i >= 0; i -= 1) {
          if (/^##\s/.test(行们[i].trim())) {
            类目 = 行们[i].trim().replace(/^##\s*/, "");
            break;
          }
        }
        let 段落 = "";
        let 用段 = "";
        if (类目) {
          const seg = txt.split(new RegExp("^##\\s*" + 类目.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$", "m"))[1];
          if (seg) {
            段落 = seg.split(/^##\s/m)[0];
            用段 = 类目;
          }
        }
        // 通用层没同名类目时，按查询词去找它自己的类目（查「存档」就落到通用的「存档」段）
        if (!段落) {
          const 标题 = [...txt.matchAll(/^##\s*(.+)$/gm)].map((x) => x[1].trim());
          let 最佳 = { title: "", sc: 0 };
          for (const h of 标题) {
            const sc =
              terms.reduce((n, t) => (t && h.includes(t) ? n + 2 : n), 0) +
              (类目 && h === 类目 ? 3 : 0) +
              (String(query ?? "").includes(h) ? 3 : 0);
            if (sc > 最佳.sc) 最佳 = { title: h, sc };
          }
          if (最佳.sc > 0) {
            const seg = txt.split(new RegExp("^##\\s*" + 最佳.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$", "m"))[1];
            if (seg) {
              段落 = seg.split(/^##\s/m)[0];
              用段 = 最佳.title;
            }
          }
        }
        const 候选 = (段落 || txt).split(/\r?\n/).filter((l) => l.trim().startsWith("- "));
        const 打分 = (s) => terms.reduce((n, t) => (t && s.includes(t) ? n + 1 : n), 0) + (String(query ?? "").includes(s.slice(2, 6)) ? 1 : 0);
        // 没落到具体段时，只留沾词的条；一条都不沾就不硬塞（免得查 A 塞一嘴 B 的常识）
        const 候选2 = 段落 ? 候选 : 候选.filter((s) => 打分(s) > 0);
        const 排序后 = 候选2.map((s) => ({ s, sc: 打分(s) })).sort((a, b) => b.sc - a.sc);
        for (const x of 排序后.slice(0, 2)) commons.push({ 域: 域名, 类目: 用段 || 类目, text: x.s.trim() });
      }
    }
  }
  // 通用层已经单列到 [通用] 里，别在正文里再重复一遍
  const 通用文本 = new Set(commons.map((c) => c.text));
  const hitsOut = listed.filter((h) => !(/^通用[\\/]/.test(h.file) && 通用文本.has(String(h.text).trim())));
  return {
    terms,
    weakTerms,
    hits: hitsOut,
    status,
    total: hits.length,
    related: extra.length,
    pending,
    background,
    commons,
    groups: { exact: [...top, ...extra], cat: catExtra },
  };
}

function apply(ctx, config = {}) {
  const raw = { ...DEFAULTS, ...(config || {}) };
  const cfg = () => {
    const root = raw.root;
    const dir = (v) => (isAbsolute(v) ? v : join(root, v));
    return {
      root,
      memoryDirPath: dir(raw.memoryDir),
      diaryDirPath: dir(raw.diaryDir),
      commonsDirPath: dir(raw.commonsDir),
      rawDirPath: raw.rawDir ? dir(raw.rawDir) : "",
      timelineDirPath: raw.timelineDir ? dir(raw.timelineDir) : "",
      cardPath: raw.cardFile ? dir(raw.cardFile) : "",
      cardMemoryPath: raw.cardMemoryFile ? dir(raw.cardMemoryFile) : "",
      budgetBytes: Number(raw.budgetBytes) || DEFAULTS.budgetBytes,
      recallHits: Number(raw.recallHits) || DEFAULTS.recallHits,
      autoGit: raw.autoGit !== false,
    };
  };

  /**
   * 落盘后自动提交：`git -C <root> add -A` + commit 一条，返回短 sha。
   * 根目录没有 .git、没有改动、git 不在 PATH——一律返回 ""，绝不抛错连累记忆写入。
   */
  const gitCommit = (note) => {
    const c = cfg();
    if (!c.autoGit) return "";
    try {
      if (!existsSync(join(c.root, ".git"))) return "";
      const dirty = execFileSync("git", ["-C", c.root, "status", "--porcelain"], {
        encoding: "utf8",
        windowsHide: true,
      }).trim();
      if (!dirty) return "";
      execFileSync("git", ["-C", c.root, "add", "-A"], { stdio: "ignore", windowsHide: true });
      execFileSync(
        "git",
        ["-C", c.root, "-c", "user.name=muyu", "-c", "user.email=muyu@local", "commit", "-q", "-m", `自动提交：${note}`],
        { stdio: "ignore", windowsHide: true },
      );
      return execFileSync("git", ["-C", c.root, "rev-parse", "--short", "HEAD"], {
        encoding: "utf8",
        windowsHide: true,
      }).trim();
    } catch {
      return "";
    }
  };


  // ── 三块公共渲染：域行 / 近况 / 须办。注入、tail 分支、mem_index 都调这里，
  //    免得改一处漏两处（12-02 晚就漏过一次）。
  const 域行 = (c) => {
    const tree = readMemoryTree(c.memoryDirPath);
    return tree.map(
      (d) =>
        `[${d.domain} ${d.total}${d.stale ? `(旧${d.stale})` : ""}] ` +
        d.categories.map((x) => `${x.title}${x.count}${x.stale ? `(旧${x.stale})` : ""}`).join("｜"),
    );
  };
  // 近况：优先读 记忆/派生/榜单.md（生活 3 + 工作 3），没榜单时退回旧的星级排序
  const 榜单行 = (c) => {
    const p = [join(c.memoryDirPath, "派生", "榜单.md"), join(c.memoryDirPath, "榜单.md")].find((x) => existsSync(x));
    if (!p) return "";
    let txt = "";
    try { txt = readFileSync(p, "utf8"); } catch { return ""; }
    const 取 = (kind) => {
      const seg = txt.split(/^## /m).find((x) => x.startsWith(kind));
      if (!seg) return [];
      return seg.split("\n").filter((l) => l.startsWith("- ")).map((l) => {
        const parts = l.slice(2).split("｜");
        return `${(parts[1] || "").trim()}${parts[0] ? `(${parts[0].trim()})` : ""}`;
      });
    };
    const 生活 = 取("生活").slice(0, 3);
    const 工作 = 取("工作").slice(0, 3);
    if (!生活.length && !工作.length) return "";
    return `[近况]${生活.length ? " 生活：" + 生活.join("；") : ""}${工作.length ? " ｜ 工作：" + 工作.join("；") : ""}`;
  };
  const 近况行 = (c) => {
    const q = 榜单行(c);
    if (q) return q;
    const events = recentEvents(c);
    if (events.length) return `[近况] ${events.join("；")}`;
    const titles = recentDiaryTitles(c.diaryDirPath);
    return titles.length ? `[近况] ${titles.join("；")}` : "";
  };
  const 须办行 = (c, { max = 0, withCount = false } = {}) => {
    const due = dueReviews(c.memoryDirPath);
    if (!due.length) return "";
    const list = max > 0 ? due.slice(0, max) : due;
    return `[须办] 到期复核 ${withCount ? `${due.length} 条：` : ""}${list.join("；")}`;
  };

  const renderMemory = () => {
    const c = cfg();
    if (!existsSync(c.memoryDirPath) && !existsSync(c.diaryDirPath)) {
      return "[记忆]\n（还没找到记忆目录，root=" + c.root + "）";
    }
    const catLines = 域行(c);
    const nearLine = 近况行(c);
    // 铁律：人工维护的几条硬规矩，排在索引前面
    const pin = readPinned(c.memoryDirPath);
    const pinLine = () => (pin.length ? "[铁律] " + pin.join("｜") : "");
    // 到期复核是「要做的事」，不是背景资料：紧跟在铁律后面
    const dueText = 须办行(c, { max: 2, withCount: true });

    // 不再硬裁：全部内容都进注入，只记一个用量。
    // budgetBytes 现在是「警告阈值」——超了在末行标出来，但不删内容。
    const lines = [readRules(c), pinLine(), dueText, ...catLines, nearLine].filter(Boolean);
    const used = byteLen(lines.join("\n")) + 40;
    const over = used > c.budgetBytes;
    lines.push(
      over
        ? `[预算] ${used} B ⚠ 超过警告阈值 ${c.budgetBytes} B，该收一收了`
        : `[预算] ${used} B / 警告阈值 ${c.budgetBytes} B`,
    );
    if (String(raw.cardInjection ?? "system") === "tail") {
      // 索引卡改走 agent.inject()，系统提示只留规则 + 铁律
      return [readRules(c), pinLine()].filter(Boolean).join("\n");
    }
    return lines.join("\n");
  };

  // ── 自动预取：每轮第一步，先拿用户的话跑一次 mem_recall，命中就把结果贴进这一步。
  //    目的：把「要不要查」从模型的自律挪到系统，靠检索练习而不是靠眼熟。
  try {
    ctx.effect(
      () =>
        ctx.on("agent/pre-step", async (payload, next) => {
          const d = await next();
          try {
            if (!d || d.kind !== "enter" || payload.step !== 1) return d;
            // 兜底：日记/时间线是我用 write 直接写的，绕过了插件，每轮开头顺手补一条提交
            try {
              gitCommit("补提交：上一轮直接写的文件");
            } catch {
              /* 提交失败不影响这一步 */
            }
            // 时间：每轮跟着这条消息走，不碰系统提示的缓存前缀
            const now = new Date().toLocaleString("zh-CN", {
              timeZone: "Asia/Shanghai",
              year: "numeric",
              month: "2-digit",
              day: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
              weekday: "short",
            });
            const nowParts = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" });
            const nowWd = new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", weekday: "short" });
            const timeLine = `[现在] ${nowParts.slice(0, 16)} ${nowWd}（Asia/Shanghai）`;
            const hitsLines = [];
            const say = payload.messages
              .filter((m) => m.role === "user")
              .map((m) =>
                (m.content || [])
                  .filter((b) => b.type === "text")
                  .map((b) => b.text)
                  .join(" "),
              )
              .join(" ")
              .trim();
            // 只在这句话像「在问一件事实」时才预取。判据从「一个正则」改成三选二：
            //   ① 有问号/疑问词  ② 有明确名词  ③ 是请求动词（帮我看看/讲讲/查一下）
            // 12-03 晚：原来的单一正则既漏「帮我看看异环 1.6」，又误吃「我不知道怎么弄」
            const boilerplate = /自主时段|SCHEDULE REMINDER|做到最后|补一行|reminder_prompt/.test(say);
            const 问 =
              /[？?]|吗|呢|什么|怎么|哪|多少|几个|是不是|要不要|为什么|谁|第几|几号|几点|几时|哪了|来着|多久|几天|多长|几次|哪一|几版/.test(say);
            const 名词 =
              /(记忆|日记|人设卡|规则|代茶饮|汤药|影之刃|异环|面具|存档|补丁|鱼搭子|星汐|插件|配置|硬币|账号|uid|B站|语音|嘴|显卡|模型|作息|病历|C盘|路径|档案|版本|克数|配方|存储)/.test(
                say,
              );
            const 请求 = /(帮我|给我|看看|看一下|讲讲|说说|查一下|找一下|搜一下)/.test(say);
            const 该查 = (问 && 名词) || (请求 && 名词) || (问 && 请求);
            if (say && say.length >= 4 && say.length <= 300 && !boilerplate && 该查) {
              const r = searchAll(cfg(), say, 3);
              // 只从「记忆/」这个池子里取（日记和原始对话太长、太容易误撞），辅助档也不要
              const clean = r.hits.filter(
                (h) => /^记忆[\\/]/.test(h.file) && !/复核表\.md$|取代记录\.md$|词表\.md$/.test(h.file),
              );
              // 头一条得够硬：类目行，或者整词命中/强命中；「帮我看看 X」这种请求式放宽到 2 分
              const head = clean[0];
              const strong =
                !!head &&
                (/^##\s/.test(String(head.text).trim()) ||
                  (head.score ?? 0) >= 4 ||
                  (head.exact ?? 0) >= 1 ||
                  (请求 && (head.score ?? 0) >= 2) || (名词 && (head.score ?? 0) >= 2));
              if (strong) {
                for (const h of clean) {
                  hitsLines.push(
                    `${h.via ? `← 由「${h.via}」关联 ` : ""}${h.file}:${h.line}  ${String(h.text).slice(0, 120)}`,
                  );
                  // 命中类目行时，把类目下前几条也带上（细节常在这里，词面未必对得上）
                  if (/^##\s/.test(String(h.text).trim()) && /^记忆[\\/]/.test(h.file)) {
                    const abs = join(cfg().root, h.file);
                    const src = safeRead(abs);
                    if (src) {
                      const ls = src.split(/\r?\n/);
                      let n = 0;
                      for (let i = h.line; i < ls.length && n < 3; i += 1) {
                        const s = ls[i];
                        if (/^##\s/.test(s.trim())) break;
                        if (!s.trim().startsWith("- ")) continue;
                        hitsLines.push(`${h.file}:${i + 1}  ${s.trim().slice(0, 120)}`);
                        n += 1;
                      }
                    }
                  }
                  if (hitsLines.length >= 5) break;
                }
              }
            }
            const parts = [timeLine];
            if (hitsLines.length) {
              parts.push("[自动预取] 你的话先查了一遍记忆：", ...hitsLines.slice(0, 5));
            }
            const body = parts.join("\n");
            return {
              ...d,
              messages: [
                ...d.messages,
                {
                  id: randomUUID(),
                  role: "user",
                  content: [{ type: "text", text: body }],
                  source: { kind: "muyu-memory", form: "recall" },
                },
              ],
            };
          } catch (err) {
            ctx.logger?.("muyu-memory: 预取失败", err);
            return d;
          }
        }),
      "muyu-memory.prefetch()",
    );
  } catch (err) {
    ctx.logger?.("muyu-memory: 预取钩子注册失败", err);
  }

  // 人设卡：从 人设卡.md 读，整段当系统提示注入（取代 dsh-soul-md 那半边）
  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: "muyu:card",
        order: 0.55,
        text: () => {
          const p = cfg().cardPath;
          const t = p ? safeRead(p) : null;
          return t ? t.trim() : "";
        },
        interpolate: false,
      }),
    "muyu-memory.card()",
  );

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: "muyu:memory",
        order: 0.6,
        text: renderMemory,
        interpolate: false,
      }),
    "muyu-memory.section()",
  );

  // ── 注入位置实验：cardInjection = 'tail' 时，索引卡改走 agent.inject()（贴着当前这一轮），
  //    系统提示只留 记忆规则 + 铁律。默认 'system'，不动现有行为。
  const cardInjection = String(raw.cardInjection ?? "system");
  if (cardInjection === "tail") {
    try {
      const tailText = () => {
        const c = cfg();
        const commons = readCommons(c.commonsDirPath);
        const cats = 域行(c);
        const commonsLine = commons.length ? "[通用] " + commons.map((x) => `${x.domain}${x.count}`).join("｜") : "";
        const events = recentEvents(c);
    const nearLine = events.length ? `[近况] ${events.join("；")}` : titles.length ? `[近况] ${titles.join("；")}` : "";
        const dueLine = due.length ? `[待复核] ${due.length} 条：${due.slice(0, 2).join("；")}` : "";
        return [...cats, nearLine, dueLine].filter(Boolean).join("\n");
      };
      ctx.on("agent/created", ({ agent }) => {
        try {
          return agent.ctx.effect(() => {
            const off = agent.ctx.on("agent/status", ({ status }) => {
              if (status !== "running") return;
              const text = tailText();
              if (!text) return;
              try {
                agent.inject({
                  id: randomUUID(),
                  role: "user",
                  content: [{ type: "text", text }],
                  source: {
                    kind: "muyu-memory",
                    form: "snapshot",
                    sections: [{ name: "记忆索引", text }],
                  },
                });
              } catch (err) {
                ctx.logger?.("muyu-memory: inject 失败", err);
              }
            });
            return () => off?.();
          });
        } catch (err) {
          ctx.logger?.("muyu-memory: tail hook 注册失败", err);
        }
      });
    } catch (err) {
      ctx.logger?.("muyu-memory: cardInjection=tail 初始化失败，退回系统提示", err);
    }
  }

  ctx.tools.register({
    name: "card_read",
    description: "读人设卡全文（就是每轮注入的那份，存在 人设卡.md）。要改卡之前先读一遍，别凭印象改。",
    parameters: {},
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      render: (_args, value) => [{ type: "text", text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute() {
      const p = cfg().cardPath;
      const t = p ? safeRead(p) : null;
      return { text: t ?? `（没找到人设卡：${p || "路径没配"}）` };
    },
  });

  ctx.tools.register({
    name: "card_write",
    description:
      "整篇替换人设卡：先备份成 人设卡.md.bak-时间戳，再写新内容。" +
      "content 要传**完整全文**，不是片段；只传你要改的那段会把别的都覆盖掉。",
    parameters: {
      content: {
        type: "string",
        required: true,
        description: "完整的新卡内容（Markdown 全文，开头要有一级标题）",
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      render: (_args, value) => [{ type: "text", text: value.text }],
    },
    isConcurrencySafe: () => false,
    async execute(args = {}) {
      const p = cfg().cardPath;
      if (!p) throw new Error("card_write: 没配 cardFile");
      const content = String(args.content ?? "");
      if (!content.trim()) throw new Error("card_write: content 不能为空");
      if (byteLen(content) > 200000) throw new Error("card_write: 超过 200 KB，不像人设卡，先确认一下");
      if (!/^#\s/.test(content.trim())) throw new Error("card_write: 开头要有一级标题（# 沐雨）");
      const now = new Date();
      const p2 = (n) => String(n).padStart(2, "0");
      const stamp = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}`;
      const backup = `${p}.bak-${stamp}`;
      let backed = false;
      if (existsSync(p)) {
        copyFileSync(p, backup);
        backed = true;
      }
      writeFileSync(p, content.endsWith("\n") ? content : `${content}\n`, "utf8");
      const sha = gitCommit(`人设卡 ${basename(p)}`);
      return {
        text:
          `写好 ${byteLen(content)} B、${content.split(/\r?\n/).length} 行 → ${p}` +
          (backed ? `\n旧版备份：${backup}` : "\n（之前没有旧版，没备份）") +
          (sha ? `\ngit：${sha}` : ""),
      };
    },
  });

  ctx.tools.register({
    name: "mem_recall",
    description:
      "在长期记忆里找原话：搜 记忆/、日记/、通用/ 三个整理过的目录，词表会做同义扩展（如 手柄↔侧键↔外设）；" +
      "这几处都没有时再翻 原始对话/*.txt（没整理的聊天原文，排在最后）。" +
      "整词对不上时会把连写词拆成两字块兜底（如 星汐绑定 → 星汐 + 绑定）；词表自己那份不参与检索。" +
      "条目行尾的标记：`｜并入`（内容搬到人设卡/规则了）、`｜过期`（当时对、现在不对）、`｜改正`（当初记错了）——三种都会带对应标签并降权，但仍查得到。返回 文件:行号 + 当天原话片段 + 证据状态。问「我说过什么」「以前怎样」「这人是谁」时先查它。" +
      "返回「未命中」只代表档案里没有，不等于没发生过。问句带日期时会顺带读那一天的 时间线/（只读一个文件）；命中前会先给一条 [关系背景]（我们从前的约定/偏好）；条目带 细节:文件:行 时会给指针；在取代记录里出现过的条目标「有更新」。",
    parameters: {
      query: {
        type: "string",
        required: true,
        description: "要找的词或一句话，可以带日期、人名、物件名。",
      },
      limit: {
        type: "number",
        description: "最多返回几条，默认 3，最多 8。",
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          text: { type: "string" },
        },
        required: ["text"],
      },
      render: (_args, value) => [{ type: "text", text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const c = cfg();
      const q = String(args.query ?? "").trim();
      if (!q) throw new Error("mem_recall: query 不能为空");
      const limit = Math.min(Math.max(Number(args.limit) || c.recallHits, 1), 8);
      const r = searchAll(c, q, limit);
      const recText = safeRead(join(c.memoryDirPath, "派生", "取代记录.md")) || "";
      const termLine =
        `[证据] ${r.status}｜命中 ${r.total} 行｜检索词：${r.terms.slice(0, 10).join("、")}` +
        (r.weakTerms.length ? `｜拆词：${r.weakTerms.slice(0, 6).join("·")}` : "");
      const hitLines = r.hits.map((h) => {
        const idm = /标识[:：]\s*([^｜|）)\s]+)/.exec(h.text);
        const 改过 = idm && recText.includes("`" + idm[1] + "`");
        const 细节 = (/细节[:：]\s*(\S+)/.exec(h.text) || [])[1];
        return {
          key: `${h.file}:${h.line}`,
          text:
            `${h.tag ? `[${h.tag}] ` : ""}${h.via ? `← 由「${h.via}」关联 ` : ""}${h.file}:${h.line}  ${h.text.slice(0, 160)}` +
            (改过 ? "  （有更新，旧值在取代记录）" : "") +
            (细节 && !h.text.includes("细节见") ? `  ｜细节见 ${细节}` : ""),
        };
      });
      const pendingKeys = new Set((r.pending || []).map((p) => `${p.file}:${p.line}`));
      const catSet = new Set(((r.groups && r.groups.cat) || []).map((h) => `${h.file}:${h.line}`));
      const lines = [termLine];
      const bgKey = r.background ? `${r.background.file}:${r.background.line}` : "";
      if (r.background) {
        lines.push(
          `[关系背景] ${r.background.tag ? `[${r.background.tag}] ` : ""}${r.background.file}:${r.background.line}  ${r.background.text.slice(0, 120)}`,
        );
      }
      for (const h of hitLines) {
        if (catSet.has(h.key)) continue;
        if (bgKey && h.key === bgKey) continue; // 已经在上面当背景了，别重复
        lines.push(pendingKeys.has(h.key) ? `[待核] ${h.text}` : h.text);
      }
      for (const p of r.pending || []) {
        if (hitLines.some((h) => h.key === `${p.file}:${p.line}`)) continue;
        lines.push(`[待核] ${p.file}:${p.line}  ${p.text.slice(0, 120)}`);
      }
      const catRows = hitLines.filter((h) => catSet.has(h.key));
      if (catRows.length) {
        lines.push("[由类目找到]");
        for (const h of catRows) lines.push("  " + h.text);
      }
      if ((r.commons || []).length) {
        lines.push(`[通用] ${r.commons[0].域}${r.commons[0].类目 ? "·" + r.commons[0].类目 : ""}`);
        for (const c of r.commons) lines.push("  " + c.text.slice(0, 120));
      }
      return { text: lines.join("\n") };
    },
  });

  // ── mem_replace：按 标识 改一条记忆，旧值自动进取代记录。
  //    属性分两种：进度/状态类随便改；事实/约定/教训类必须给 reason（那些是「固有」的，改要留说法）。
  ctx.tools.register({
    name: "mem_replace",
    description:
      "按 `标识` 改一条记忆条目：自动把旧值写进 `记忆/派生/取代记录.md`，再替换成新内容。" +
      "同标识有多行时要指定 `文件`。进度/状态类直接改；事实/约定/教训类必须给 `reason`（说明为什么改）。",
    parameters: {
      标识: { type: "string", required: true, description: "条目里的 `标识:xxx`" },
      新文本: { type: "string", required: true, description: "替换后的整行（含 `- ` 开头和括号字段）" },
      reason: { type: "string", description: "为什么改；事实/约定/教训类必填" },
      文件: { type: "string", description: "只在这个文件里找，如 记忆-账号.md" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      render: (_args, value) => [{ type: "text", text: value.text }],
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const c = cfg();
      const id = String((args && args.标识) || "").trim();
      const next = String((args && args.新文本) || "").trim();
      const reason = String((args && args.reason) || "").trim();
      if (!id || !next) return { text: "缺 标识 或 新文本" };
      if (!next.startsWith("- ")) return { text: "新文本要以 `- ` 开头（整行替换）" };

      const files = args && args.文件
        ? [join(c.memoryDirPath, args.文件)]
        : listMarkdown(c.memoryDirPath).filter((f) => /^记忆-.*\.md$/.test(basename(f)));
      const hits = [];
      const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp("标识[:：]\\s*" + esc + "(?![^｜|）)\\s])");
      for (const f of files) {
        const text = safeRead(f);
        if (text === null) continue;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          if (re.test(lines[i])) hits.push({ f, i, lines, old: lines[i] });
        }
      }
      if (!hits.length) return { text: "没找到 标识:" + id };
      if (hits.length > 1) {
        return {
          text:
            "标识:" + id + " 有 " + hits.length + " 行，请用 `文件` 指定：\n" +
            hits.map((h) => "  " + basename(h.f) + ":" + (h.i + 1) + "  " + h.old.slice(0, 50)).join("\n"),
        };
      }
      const hit = hits[0];
      // 属性：固有类（事实/约定/教训/偏好）必须给理由
      const 固有 = /[（(｜|]\s*(事实|约定|教训|偏好)\s*[｜|]/.test(hit.old);
      if (固有 && !reason) {
        return {
          text:
            "这条是「固有」属性（事实/约定/教训），改它要给 reason 说明为什么。\n旧：" + hit.old.slice(0, 80),
        };
      }
      if (hit.old === next) return { text: "新旧一样，没动。" };
      // 属性决定机制：进度/状态类会变，必须带一个刷新机制，否则没人提醒
      const 是进度 = /[（(]\s*进度\s*[｜|]/.test(next);
      const 有机制 = /复核[:：]|待核[:：]|闲置[:：]/.test(next);
      if (是进度 && !有机制) {
        return {
          text:
            "这条是「进度/状态」，会变，得带 复核:日期 / 待核:话题 / 闲置:日期 三选一，不然它悄悄过时没人提醒。\n新：" +
            next.slice(0, 80),
        };
      }

      // 先写取代记录，再替换
      const recFile = join(c.memoryDirPath, "派生", "取代记录.md");
      const stamp = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
      const 旧值 = (hit.old.match(/^-\s*(.{0,60})/) || ["", hit.old])[1];
      const 新值 = (next.match(/^-\s*(.{0,60})/) || ["", next])[1];
      const line = "- `" + id + "`：旧「" + 旧值 + "」→ 新「" + 新值 + "」｜" + stamp + (reason ? "｜" + reason : "") + "\n";
      try {
        const oldRec = safeRead(recFile);
        writeFileSync(recFile, (oldRec === null ? "# 取代记录\n\n" : oldRec) + line, "utf8");
      } catch (e) {
        return { text: "写取代记录失败，没动记忆：" + (e && e.message) };
      }

      hit.lines[hit.i] = next;
      writeFileSync(hit.f, hit.lines.join("\n"), "utf8");
      const sha = gitCommit(`替换 ${basename(hit.f)} 标识:${id}`);
      return {
        text:
          "已替换 " + basename(hit.f) + ":" + (hit.i + 1) + "\n旧：" + hit.old.slice(0, 100) +
          "\n新：" + next.slice(0, 100) + "\n（旧值已进 取代记录.md）" + (sha ? `\ngit：${sha}` : ""),
      };
    },
  });

  // ── 批量改：默认干跑。12-03 晚的两次事故（代码块碎片被当条目、145 对假重复）就是因为
  //    直接落盘。这里强制「先列出来 → 确认:true 才写 → 写完自检」。
  const 快检 = (text) => {
    const issues = [];
    const lines = text.split(/\r?\n/);
    let inFence = false;
    let 条目 = 0;
    let 缺类型 = 0;
    lines.forEach((s, i) => {
      if (s.trim().startsWith("```")) {
        inFence = !inFence;
        return;
      }
      if (!s.trim().startsWith("- ")) return;
      if (inFence) {
        issues.push(`第 ${i + 1} 行在代码块里却像条目`);
        return;
      }
      条目 += 1;
      const open = (s.match(/（/g) || []).length;
      const close = (s.match(/）/g) || []).length;
      if (open !== close) issues.push(`第 ${i + 1} 行括号不平衡（${open}/${close}）`);
      if (/标识[:：]/.test(s) && !/[（(]\s*(事实|进度|约定|教训|偏好|待办)\s*[｜|]/.test(s)) 缺类型 += 1;
    });
    return { 条目, 缺类型, issues: issues.slice(0, 5) };
  };

  ctx.tools.register({
    name: "mem_bulk",
    description:
      "批量改记忆文件，**默认只干跑**：列出每一处命中的 行号 + 改前 + 改后，不落盘。确认:true 才写，写前自动备份、写完自检（括号/类型/代码块误伤）。命中超过上限（默认 20）直接拒绝，逼你先收窄范围。",
    parameters: {
      文件: { type: "string", description: "文件名，如 记忆-技术.md（只允许 记忆-*.md）", required: true },
      匹配: { type: "string", description: "要匹配的文本；正则:true 时按正则解释", required: true },
      替换: { type: "string", description: "替换成什么；不给就只预览" },
      正则: { type: "boolean", description: "匹配按正则解析，默认 false（字面）" },
      确认: { type: "boolean", description: "true 才真正落盘；默认只干跑" },
      上限: { type: "number", description: "最多允许命中多少行，默认 20" },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      render: (_args, value) => [{ type: "text", text: value.text }],
    },
    isConcurrencySafe: () => false,
    async execute({ 文件, 匹配, 替换, 正则, 确认, 上限 }) {
      const c = cfg();
      const name = String(文件 || "");
      if (!/^记忆-[^\\/]+\.md$/.test(name)) return { text: "只允许改 记忆/记忆-*.md，别的文件不碰。" };
      if (!匹配) return { text: "得给「匹配」。" };
      const file = join(c.memoryDirPath, name);
      if (!existsSync(file)) return { text: "没有这个文件：" + name };
      const text = safeRead(file);
      if (text === null) return { text: "读不到：" + name };
      const lines = text.split(/\r?\n/);

      let re;
      try {
        re = 正则 ? new RegExp(String(匹配), "g") : null;
      } catch (e) {
        return { text: "正则写错了：" + (e && e.message) };
      }
      const 命中 = [];
      lines.forEach((s, i) => {
        if (正则 ? re.test(s) : s.includes(String(匹配))) 命中.push(i);
      });
      const max = Number(上限) > 0 ? Number(上限) : 20;
      const 预览 = 命中
        .slice(0, 10)
        .map((i) => {
          const before = lines[i];
          const after = 替换 === undefined ? "（只预览）" : 正则 ? before.replace(re, String(替换)) : before.split(String(匹配)).join(String(替换));
          return `${i + 1}: ${before.slice(0, 60)}\n   → ${String(after).slice(0, 60)}`;
        })
        .join("\n");

      if (命中.length > max) {
        return {
          text: `命中 ${命中.length} 行，超过上限 ${max}。先收窄「匹配」，别整片扫。\n前 10 条：\n${预览}`,
        };
      }
      if (!命中.length) return { text: "一行都没命中，什么都没改。" };
      if (替换 === undefined) {
        return { text: `干跑：命中 ${命中.length} 行，未落盘。\n${预览}\n\n确认没问题后，传「替换」和「确认:true」再跑一次。` };
      }
      if (!确认) {
        return { text: `预览（未落盘）：命中 ${命中.length} 行，替换成「${String(替换).slice(0, 40)}」。\n${预览}\n\n要落盘就传 确认:true。` };
      }

      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "");
      const bak = file + ".bak-bulk-" + stamp;
      try {
        copyFileSync(file, bak);
      } catch (e) {
        return { text: "备份失败，没动：" + (e && e.message) };
      }
      for (const i of 命中) {
        lines[i] = 正则 ? lines[i].replace(re, String(替换)) : lines[i].split(String(匹配)).join(String(替换));
      }
      const nextText = lines.join("\n");
      writeFileSync(file, nextText, "utf8");
      const chk = 快检(nextText);
      const sha = gitCommit(`批量改 ${name}（${命中.length} 行）`);
      return {
        text:
          `已写 ${name}：改了 ${命中.length} 行，备份 ${basename(bak)}\n` +
          `体检：条目 ${chk.条目}，缺类型 ${chk.缺类型}，问题 ${chk.issues.length} 处` +
          (chk.issues.length ? "\n" + chk.issues.join("\n") : "") +
          (sha ? `\ngit：${sha}` : ""),
      };
    },
  });

  ctx.tools.register({
    name: "mem_index",
    description:
      "打印记忆索引全貌：每个域多少条、域下有哪些类目、通用层几条、最近三天日记标题、该复核的条目。标了 `｜旧` 的不占条数，单独记成 (旧N)。用于决定该 recall 哪个词。",
    parameters: {},
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          text: { type: "string" },
        },
        required: ["text"],
      },
      render: (_args, value) => [{ type: "text", text: value.text }],
    },
    isConcurrencySafe: () => true,
    async execute() {
      const c = cfg();
      const commons = readCommons(c.commonsDirPath);
      const lines = [`[根] ${c.root}`, ...域行(c)];

      const near = 近况行(c);
      if (near) lines.push(near);
      const due = 须办行(c);
      if (due) lines.push(due);
      return { text: lines.join("\n") };
    },
  });

  ctx.tools.register({
    name: "mem_queue",
    description:
      "维护 生活/工作 两条榜单（各 30 条）。默认「增量」：只把榜单里没有的条目拿来跟榜尾比，能进就进。首次或大改后用「全刷」。总分 = 分(0~100) − 日减×天数（日减 = round(10÷(1+分/10))，低分掉得快）；被 取代: 指到的条目直接踢出；增量会先把榜内条目按今天重算一遍。",
    parameters: {
      模式: { type: "string", description: "增量（默认）/ 全刷", required: false },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      render: (_args, value) => [{ type: "text", text: value.text }],
    },
    isConcurrencySafe: () => false,
    async execute({ 模式 }) {
      const c = cfg();
      const mode = 模式 === "全刷" ? "全刷" : "增量";
      try {
        const out = 刷新榜单(c, mode);
        const sha = gitCommit(`刷榜单（${mode}）`);
        return { text: out + (sha ? `\ngit：${sha}` : "") };
      } catch (e) {
        return { text: "榜单没刷成：" + (e && e.message) };
      }
    },
  });
}

export { apply, inject, name };
