#!/usr/bin/env python3
"""
GREATMAT 矩阵 CSV → 种子 JSON 提取器（2026-12-22）
============================================================================
读取 /Users/tim/work/greatemat 的四语规划 CSV，按表头名映射为结构化 JSON，
供 scripts/seed-greatemat-matrix-2026-12-22.js 写入活库（app_id=greatemat）。

用法：
  python3 scripts/extract-greatemat-matrix-2026-12-22.py [out.json]
默认输出 /tmp/greatemat-matrix.json。
"""
import csv, json, re, sys, unicodedata, os

CSV = "/Users/tim/work/greatemat/greatmat-关键词矩阵-60篇-四语规划.csv"
OUT = sys.argv[1] if len(sys.argv) > 1 else "/tmp/greatemat-matrix.json"

LANGS = ["en", "zh-hans", "de", "ja"]
# 表头语言段前缀（CSV 列名里的语言标记）
LANG_PREFIX = {"en": "English", "zh-hans": "简体中文", "de": "Deutsch", "ja": "日本語"}


def split_locale_block(text):
    """'en:X, Y / zh-hans:U, V / de:...' → {en:[...], zh-hans:[...], ...}"""
    out = {l: [] for l in LANGS}
    if not text or not text.strip():
        return out
    for part in re.split(r"\s/\s", text.strip()):
        if ":" not in part:
            continue
        lang, val = part.split(":", 1)
        lang = lang.strip()
        if lang in out:
            out[lang] = [x.strip() for x in val.split(",") if x.strip()]
    return out


def slugify(label):
    t = unicodedata.normalize("NFKD", label.lower())
    t = re.sub(r"[^a-z0-9]+", "-", t).strip("-")
    return t


def split_keywords(text):
    if not text or not text.strip():
        return []
    return [x.strip() for x in re.split(r",|、", text) if x.strip()]


def main():
    with open(CSV, encoding="utf-8-sig") as f:
        rows = list(csv.reader(f))
    header = rows[0]
    col = {name: i for i, name in enumerate(header)}

    def cell(row, name):
        i = col.get(name)
        return row[i].strip() if i is not None and i < len(row) else ""

    articles = []
    cat_names = {}
    tag_names = {}  # tag slug -> {lang: label}
    tag_slug_by_label = {}

    for row in rows[1:]:
        if not row or not cell(row, "slug"):
            continue
        slug = cell(row, "slug")
        cat_slug = cell(row, "类目slug")
        cat_block = split_locale_block(cell(row, "类目名(四语)"))
        tag_block = split_locale_block(cell(row, "标签名(四语)"))

        # 类目四语名（按 slug 归集，跨篇一致）
        cat_names.setdefault(cat_slug, cat_block)

        # 标签：以英文标签派生 slug，四语标签按位置/文本归集
        en_labels = tag_block["en"]
        slugs = [slugify(lab) for lab in en_labels]
        for lang, labels in tag_block.items():
            for lab in labels:
                tag_slug_by_label.setdefault((lang, lab), None)
        for en_lab, sl in zip(en_labels, slugs):
            names = {}
            # 用同语言列表与 en 列表顺序对齐
            for lang in LANGS:
                labs = tag_block[lang]
                idx = en_labels.index(en_lab) if en_lab in en_labels else -1
                names[lang] = labs[idx] if 0 <= idx < len(labs) else en_lab
            tag_names[sl] = names

        seo = {}
        for lang in LANGS:
            p = LANG_PREFIX[lang]
            seo[lang] = {
                "focus": cell(row, f"{p}主攻词"),
                "title": cell(row, f"{p}标题"),
                "description": cell(row, f"{p}Meta描述"),
                "keywords": split_keywords(cell(row, f"{p}Meta关键词")),
            }

        def split_links(text):
            return [x.strip() for x in re.split(r"\|", text) if x.strip()]

        articles.append({
            "order": int(cell(row, "全局序号") or 0),
            "intent_code": cell(row, "意图编号"),
            "slug": slug,
            "category": cat_slug,
            "product_line": cell(row, "产品线"),
            "intent": cell(row, "意图"),
            "content_type": cell(row, "内容类型"),
            "priority": cell(row, "优先级"),
            "target_word_count": int(re.sub(r"[^\d]", "", cell(row, "目标篇幅(英文词)")) or 0),
            "tags": slugs,
            "tags_by_lang": tag_block,
            "seo": seo,
            "links": {
                "first_publish": split_links(cell(row, "内链slug(首发)")),
                "round2_deferred": split_links(cell(row, "待补内链slug(第二轮)")),
            },
        })

    categories = [
        {"slug": s, "names": names, "name": names.get("zh-hans") or names.get("en")}
        for s, names in sorted(cat_names.items())
    ]
    tags = [
        {"slug": s, "names": names, "name": names.get("zh-hans") or names.get("en")}
        for s, names in sorted(tag_names.items())
    ]

    payload = {
        "app_id": "greatemat",
        "categories": categories,
        "tags": tags,
        "articles": articles,
    }

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    print(f"articles={len(articles)} categories={len(categories)} tags={len(tags)}")
    print(f"forward={sum(1 for a in articles if a['links']['first_publish'])} "
          f"round2={sum(1 for a in articles if a['links']['round2_deferred'])}")
    print(f"written: {OUT}")


if __name__ == "__main__":
    main()
