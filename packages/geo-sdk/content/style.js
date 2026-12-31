/**
 * Plain-language / style gate (G21, 2026-12-31)
 * ============================================================================
 * Sunk down from the tengence rewrite batch: the recurring defects were opaque
 * jargon, marketing filler, translationese, over-long sentences/paragraphs and a
 * "lead line + restatement" double layer. This module holds the lexicons and the
 * pure, DB-free analysis functions so the writing gate (check/index.js) and the
 * read-only corpus scan share one implementation.
 *
 * Two tiers, matching the user-confirmed split:
 *   HARD  — pure jargon / marketing words that must be rewritten before publish.
 *           Always-hard, same tier as the existing "Banned words" row.
 *   SOFT  — filler adverbs, formulaic openings/closings, translationese, length
 *           signals and the double-layer weak signal. Advisory only; they point at
 *           what to review, they never block a publish.
 *
 * Boundaries (false-positive guardrails, see pitfalls.md):
 *   - Technical / standard terms are NOT jargon and stay OUT of every list:
 *     链路/矩阵/生态/对齐/打通/沉淀/闭环/布局/打法/漏斗/转化/归因/留存/召回/候选/
 *     粗排/排序/重排, plus the trilingual glossary entries.
 *   - Homograph words (leverage / unlock / navigate) are scanned at the word form;
 *     the literal technical sense is reviewed by a human, not auto-blocked.
 * ============================================================================
 */

const WORD_LANGS = new Set(['en', 'de']);
const isWordLang = (lang) => WORD_LANGS.has(lang);

// ---------------------------------------------------------------------------
// Lexicons
// ---------------------------------------------------------------------------

/** HARD (Chinese): pure management / marketing jargon. Always blocks publish.
 *  颗粒度 (granularity) / 范式 (paradigm) are technical terms and are NOT here;
 *  加码 ("increase the bet/投入") is a soft filler rather than a hard jargon. */
const HARD_ZH = [
  '赋能', '抓手', '护城河', '心智',
  '生态位', '组合拳', '降维打击', '拉通', '发力', '深耕',
];

/** HARD (English): none. Every English inflated/marketing word has a legitimate
 *  technical or literal sense in these articles (synergy as an anchor slug/title,
 *  holistic judgement, best-in-class benchmark, user empowerment, unlock a paid
 *  add-on, navigate the content). The machine cannot separate the marketing
 *  sense from that, so they all sit in SOFT_EN for human review rather than block. */
const HARD_EN = [];

/** SOFT (Chinese): hollow intensifiers / filler — swap for a concrete consequence/number. */
const SOFT_ZH_ADV = [
  '非常重要', '至关重要', '极大地', '显著提升', '大力', '充分', '加码',
];

/** SOFT (Chinese): formulaic openings. "随着…" is scoped to the development/
 * 普及 pattern so a plain "随着用户量增长" narrative is not flagged. */
const SOFT_ZH_OPEN = [
  '在当今',
  /随着[^，。、；\n]{0,16}(?:的)?(?:发展|普及|深入|推进|提升|加剧)/,
];

/** SOFT (Chinese): formulaic closings. */
const SOFT_ZH_CLOSE = [
  '综上所述', '总而言之', '值得一提的是', '众所周知',
];

/** SOFT (English): inflated filler / vague intensifiers / ambiguous marketing
 *  words whose literal or technical sense must be reviewed by a human. */
const SOFT_EN = [
  { word: 'synergy', re: /\bsynerg(?:y|ies)\b/gi },
  { word: 'empower', re: /\bempower(?:ed|ing|s|ment)?\b/gi },
  { word: 'holistic', re: /\bholistic(?:ally)?\b/gi },
  { word: 'best-in-class', re: /\bbest[- ]in[- ]class\b/gi },
  { word: 'cutting-edge', re: /\bcutting[- ]edge\b/gi },
  { word: 'game-changer', re: /\bgame[- ]changer(?:s)?\b/gi },
  { word: 'robust', re: /\brobust(?:ly)?\b/gi },
  { word: 'seamless', re: /\bseamless(?:ly)?\b/gi },
  { word: 'leverage', re: /\bleverag(?:e|ed|ing|es)\b/gi },
  { word: 'unlock', re: /\bunlock(?:ed|ing|s)?\b/gi },
  { word: 'navigate', re: /\bnavigat(?:ed|ing|es|ion|or)?\b/gi },
  { word: 'play a crucial role', re: /\bplays?\s+a\s+crucial\s+role\b/gi },
  { word: 'play a vital role', re: /\bplays?\s+a\s+vital\s+role\b/gi },
  { word: 'play a key role', re: /\bplays?\s+a\s+key\s+role\b/gi },
  { word: 'a wide range of', re: /\ba\s+wide\s+range\s+of\b/gi },
];

/** SOFT (Chinese): translationese sentence patterns. */
const TRANSLATESE_ZH = [
  /这很重要因为它/,
  /使得[^，。；\n]{0,12}得以/,
  /作为[^，。；\n]{0,10}的(?:一种|一个|一项|方式|手段)/,
];

/** Length / overlap thresholds. Calibrated on the 2026-12-31 read-only corpus:
 *  zh avg-sentence p50=35 / p75=41, so the zh advisory line sits near p75 (40);
 *  a 60-char single sentence flagged 84% of zh articles, so the long-sentence
 *  line is 70. en values are near p75-p90 of its own distribution. The double-
 *  layer signal needs a short head (>=4 tokens) and a high token overlap to
 *  cut single-character-token false positives. */
const THRESH = {
  zh: { avgSentence: 40, longSentence: 70, longParagraph: 200 },
  en: { avgSentence: 25, longSentence: 40, longParagraph: 120 },
  doubleLayerOverlap: 0.65,
  doubleLayerMinHead: 4,
};

const ZH_STOP = new Set([
  '的', '了', '和', '是', '在', '与', '及', '或', '而', '但', '也', '都', '就',
  '这', '那', '它', '其', '之', '等', '把', '被', '让', '使', '对', '从', '向',
  '为', '以', '于', '上', '下', '中', '一', '个', '我们', '他们', '可以',
  '需要', '进行', '没有', '不是', '这个', '一个', '以及', '因为', '所以',
  '如果', '但是', '通过', '能够', '已经', '还是', '其中', '本文', '这里',
]);

const EN_STOP = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'is', 'are',
  'was', 'be', 'our', 'we', 'they', 'this', 'that', 'with', 'as', 'by', 'from',
  'at', 'it', 'its', 'you', 'can', 'will', 'have', 'has', 'not', 'but', 'if',
  'then', 'than', 'which', 'their', 'his', 'her', 'these', 'those',
]);

// ---------------------------------------------------------------------------
// Cleaning + segmentation
// ---------------------------------------------------------------------------

/** Strip code blocks, URLs, HTML and markdown scaffolding so length/overlap are
 *  measured on reader-facing prose only. */
function stripNoise(md) {
  let t = String(md || '');
  t = t.replace(/^---[\s\S]*?---\n/, ''); // front matter
  t = t.replace(/```[\s\S]*?```/g, '');   // fenced code
  t = t.replace(/`[^`\n]*`/g, '');        // inline code
  t = t.replace(/https?:\/\/\S+/g, ' ');  // urls
  t = t.replace(/<[^>]+>/g, ' ');         // html tags
  return t;
}

/** Prose paragraphs only: skip headings, lists, quotes, tables, rules. */
function proseParagraphs(t) {
  const paras = [];
  let buf = [];
  const flush = () => {
    const txt = buf.join(' ').trim();
    if (txt) paras.push(txt);
    buf = [];
  };
  for (const line of t.split('\n')) {
    const s = line.trim();
    if (!s) { flush(); continue; }
    if (/^#{1,6}\s/.test(s)) { flush(); continue; }
    if (/^[-*+]\s/.test(s) || /^\d+[.)]\s/.test(s)) { flush(); continue; }
    if (/^>\s?/.test(s)) { flush(); continue; }
    if (/^\|/.test(s)) { flush(); continue; }
    if (/^---+$/.test(s)) { flush(); continue; }
    buf.push(s);
  }
  flush();
  return paras;
}

function splitSentences(para, lang) {
  if (isWordLang(lang)) {
    return para
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return para
    .split(/[。！？!?；;]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function sentenceLen(s, lang) {
  return isWordLang(lang)
    ? s.trim().split(/\s+/).filter(Boolean).length
    : s.replace(/\s/g, '').length;
}

function tokenSet(s, lang) {
  const set = new Set();
  if (isWordLang(lang)) {
    const words = s.toLowerCase().match(/[a-z][a-z-]*/g) || [];
    for (const w of words) {
      if (!EN_STOP.has(w) && w.length > 1) set.add(w);
    }
  } else {
    const chars = s.match(/[一-龥]/g) || [];
    for (const ch of chars) {
      if (!ZH_STOP.has(ch)) set.add(ch);
    }
  }
  return set;
}

// ---------------------------------------------------------------------------
// Hit scanners
// ---------------------------------------------------------------------------

function contextAround(text, index, len) {
  return text.slice(Math.max(0, index - 12), index + len + 12).replace(/\s+/g, ' ').trim();
}

/** Scan Chinese literal strings against the plain text. */
function scanZhStrings(text, words) {
  const hits = [];
  const lower = text.toLowerCase();
  for (const w of words) {
    const idx = [];
    let i = -1;
    while ((i = lower.indexOf(w.toLowerCase(), i + 1)) >= 0) idx.push(i);
    if (idx.length) {
      hits.push({
        word: w,
        count: idx.length,
        contexts: idx.slice(0, 3).map((k) => contextAround(text, k, w.length)),
      });
    }
  }
  return hits;
}

/** Scan English regex lexicons against the plain text. */
function scanEnRegex(text, entries) {
  const hits = [];
  for (const entry of entries) {
    const re = new RegExp(entry.re.source, 'gi');
    const idx = [];
    let m;
    while ((m = re.exec(text)) !== null) idx.push(m.index);
    if (idx.length) {
      hits.push({
        word: entry.word,
        count: idx.length,
        contexts: idx.slice(0, 3).map((k) => contextAround(text, k, entry.word.length)),
      });
    }
  }
  return hits;
}

/** Scan Chinese patterns (formulaic openings / translationese). Each entry is
 *  either a literal string or a RegExp. */
function scanZhRegex(text, patterns) {
  const hits = [];
  for (const p of patterns) {
    const idx = [];
    let label;
    if (typeof p === 'string') {
      label = p;
      let i = -1;
      while ((i = text.indexOf(p, i + 1)) >= 0) idx.push(i);
    } else {
      const re = new RegExp(p.source, 'g');
      let m;
      while ((m = re.exec(text)) !== null) {
        idx.push(m.index);
        label = m[0];
      }
    }
    if (idx.length) {
      hits.push({
        word: label,
        count: idx.length,
        contexts: idx.slice(0, 3).map((k) => contextAround(text, k, label.length)),
      });
    }
  }
  return hits;
}

/** Double-layer weak signal: a lead sentence whose content the following
 *  sentences mostly restate (token overlap above threshold). Advisory only. */
function doubleLayerSignals(paras, lang) {
  const out = [];
  for (const p of paras) {
    const sents = splitSentences(p, lang);
    if (sents.length < 2) continue;
    const head = tokenSet(sents[0], lang);
    const rest = tokenSet(sents.slice(1).join(' '), lang);
    if (head.size < THRESH.doubleLayerMinHead || !rest.size) continue;
    const inter = [...head].filter((w) => rest.has(w)).length;
    const overlap = inter / head.size;
    if (overlap >= THRESH.doubleLayerOverlap) {
      out.push({ overlap: +overlap.toFixed(2), head: sents[0].slice(0, 40) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Aggregate
// ---------------------------------------------------------------------------

/**
 * Analyze one article body for G21 plain-language defects.
 * @param {string} md article body markdown
 * @param {string} lang zh-hans | zh-hant | en | de
 * @returns {object} { lang, hardHits, softHits, formulaicHits, translationeseHits,
 *   stats: { avgSentenceLen, longSentences, longParagraphs, totalSentences,
 *            totalParagraphs }, doubleLayer }
 */
function analyzeStyle(md, lang) {
  const plain = stripNoise(md);
  const paragraphs = proseParagraphs(plain);
  const threshold = isWordLang(lang) ? THRESH.en : THRESH.zh;

  const hardHits = isWordLang(lang)
    ? scanEnRegex(plain, HARD_EN)
    : scanZhStrings(plain, HARD_ZH);

  const softHits = isWordLang(lang)
    ? scanEnRegex(plain, SOFT_EN)
    : scanZhStrings(plain, SOFT_ZH_ADV);

  const formulaicHits = isWordLang(lang)
    ? []
    : [...scanZhRegex(plain, SOFT_ZH_OPEN), ...scanZhStrings(plain, SOFT_ZH_CLOSE)];

  const translationeseHits = isWordLang(lang)
    ? []
    : scanZhRegex(plain, TRANSLATESE_ZH);

  // Length signals over prose only.
  const sentences = [];
  for (const p of paragraphs) sentences.push(...splitSentences(p, lang));
  const totalSentences = sentences.length;
  const totalChars = sentences.reduce((n, s) => n + sentenceLen(s, lang), 0);
  const avgSentenceLen = totalSentences ? totalChars / totalSentences : 0;
  const longSentences = sentences.filter((s) => sentenceLen(s, lang) > threshold.longSentence).length;
  const longParagraphs = paragraphs.filter((p) => sentenceLen(p, lang) > threshold.longParagraph);

  const doubleLayer = doubleLayerSignals(paragraphs, lang);

  return {
    lang,
    hardHits,
    softHits,
    formulaicHits,
    translationeseHits,
    stats: {
      avgSentenceLen: +avgSentenceLen.toFixed(1),
      longSentences,
      longParagraphs: longParagraphs.length,
      totalSentences,
      totalParagraphs: paragraphs.length,
    },
    longParagraphSamples: longParagraphs.slice(0, 3).map((p) => p.slice(0, 40)),
    doubleLayer,
  };
}

module.exports = {
  HARD_ZH,
  HARD_EN,
  SOFT_ZH_ADV,
  SOFT_ZH_OPEN,
  SOFT_ZH_CLOSE,
  SOFT_EN,
  TRANSLATESE_ZH,
  THRESH,
  analyzeStyle,
  // exported for unit tests
  stripNoise,
  proseParagraphs,
  splitSentences,
  tokenSet,
};
