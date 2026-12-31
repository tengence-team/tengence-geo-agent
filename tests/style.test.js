/**
 * G21 plain-language / style gate (2026-12-31)
 * ============================================================================
 * Locks in the pure functions of content/style.js:
 *   - hard jargon/marketing terms are detected (zh + en, incl. inflected forms)
 *   - technical / glossary terms are NOT false-flagged as jargon
 *   - soft lexicons (filler, formulaic openings/closings, translationese)
 *   - sentence / paragraph length signals
 *   - lead-and-restate double-layer weak signal
 * No database, no network.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const REPO = require('path').resolve(__dirname, '..');
const style = require(REPO + '/packages/geo-sdk/content/style');

const zhHard = '我们要为客户赋能，打造增长抓手，筑起护城河，抢占用户心智，实现降维打击。';
const zhWhite = '召回链路经过向量检索与倒排召回，候选进入漏斗，对齐转化口径，沉淀为模型特征，形成数据闭环；两阶段检索范式和数据颗粒度都要写清。';
const enInflated = 'We leverage a robust synergy to empower clients with a best-in-class, cutting-edge unlock of value.';
const enSoftOnly = 'We leverage the data to improve conversion; this plays a crucial role in a wide range of cases.';

test('zh hard jargon words are detected; technical glossary terms are not', () => {
  const r = style.analyzeStyle(zhHard + '\n' + zhWhite, 'zh-hans');
  const hardWords = r.hardHits.map((h) => h.word);
  for (const w of ['赋能', '抓手', '护城河', '心智', '降维打击']) {
    assert.ok(hardWords.includes(w), 'missing hard hit: ' + w);
  }
  const white = ['链路', '矩阵', '召回', '漏斗', '对齐', '沉淀', '闭环', '候选', '范式', '颗粒度'];
  for (const w of white) {
    assert.ok(!hardWords.includes(w), 'false positive on technical term: ' + w);
  }
});

test('en inflated words are advisory only: English has no hard jargon list', () => {
  const r = style.analyzeStyle(enInflated, 'en');
  // English words carry literal/technical senses, so none are hard-blocked.
  assert.equal(r.hardHits.length, 0);
  const softWords = r.softHits.map((h) => h.word);
  for (const w of ['synergy', 'empower', 'best-in-class', 'cutting-edge', 'leverage', 'unlock']) {
    assert.ok(softWords.includes(w), 'missing soft hit: ' + w);
  }

  const soft = style.analyzeStyle(enSoftOnly, 'en');
  assert.ok(soft.softHits.some((h) => h.word === 'leverage'));
  // "number of" is a normal quantifier and must not be flagged.
  const quant = style.analyzeStyle('A number of customers asked about pricing.', 'en');
  assert.equal(quant.softHits.length, 0);
});

test('formulaic openings and closings are detected (zh)', () => {
  const r = style.analyzeStyle('综上所述，值得一提的是，随着行业的快速发展，方案成立。', 'zh-hans');
  const words = r.formulaicHits.map((h) => h.word);
  assert.ok(words.includes('综上所述'));
  assert.ok(words.includes('值得一提的是'));
  assert.ok(words.some((w) => /发展/.test(w)));
});

test('length signals: a long sentence is counted, a plain short piece is not', () => {
  const long = '这是一个特别长的句子，'.repeat(9) + '收尾。';
  const longR = style.analyzeStyle(long, 'zh-hans');
  assert.ok(longR.stats.longSentences >= 1, 'expected a long sentence');

  const plain = '召回先做宽。排序再收紧。每一步都有数据。';
  const plainR = style.analyzeStyle(plain, 'zh-hans');
  assert.equal(plainR.stats.longSentences, 0);
  assert.equal(plainR.stats.longParagraphs, 0);
});

test('double-layer weak signal: lead restated in the following sentences', () => {
  const doubled = '搜索召回决定进来的候选范围。搜索召回的候选范围，就是被检索回来、进入下一步的那一批对象，召回范围越宽候选越多。';
  const r = style.analyzeStyle(doubled, 'zh-hans');
  assert.ok(r.doubleLayer.length >= 1, 'expected a double-layer signal');

  const distinct = '倒排召回靠关键词匹配，向量召回靠语义相近。两类通道互补，覆盖不同问法。';
  const r2 = style.analyzeStyle(distinct, 'zh-hans');
  assert.equal(r2.doubleLayer.length, 0);
});

test('a plain, factual article has no hard hits and no double layer', () => {
  const body = [
    '## 一、现状',
    '站内搜索平均每次返回 47 个候选，只有 9 个被点击。',
    '## 二、做法',
    '先收紧召回入口，再在排序环节加入点击率特征。',
    '两周后点击候选从 9 个升到 14 个。',
  ].join('\n');
  const r = style.analyzeStyle(body, 'zh-hans');
  assert.equal(r.hardHits.length, 0);
  assert.equal(r.doubleLayer.length, 0);
});
