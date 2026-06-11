from __future__ import annotations

import hashlib
import json
import math
import re
import sys
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

try:
    from .schemas import Card, DebugAssignment, DebugInfo, Deck, Paragraph, ProcessRequest, Stats, Topic
except ImportError:
    from schemas import Card, DebugAssignment, DebugInfo, Deck, Paragraph, ProcessRequest, Stats, Topic


MAX_TEXT_LENGTH = 20_000
SUMMARY_LIMIT = 60
VECTOR_SIZE = 128
HEADING_RE = re.compile(r"^\s{0,3}#{1,6}\s+")
LIST_RE = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+")
WHITESPACE_RE = re.compile(r"\s+")
ENGLISH_TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z0-9-]{1,24}")
CHINESE_BLOCK_RE = re.compile(r"[\u4e00-\u9fff]{2,}")
SENTENCE_SPLIT_RE = re.compile(r"(?<=[。！？!?；;])\s+")

ENGLISH_STOPWORDS = {
    "a",
    "an",
    "and",
    "are",
    "as",
    "at",
    "be",
    "by",
    "for",
    "from",
    "in",
    "into",
    "is",
    "it",
    "of",
    "on",
    "or",
    "that",
    "the",
    "this",
    "to",
    "with",
}

CHINESE_STOPWORDS = {
    "以及",
    "但是",
    "可以",
    "如果",
    "例如",
    "需要",
    "我們",
    "你們",
    "他們",
    "是否",
    "因為",
    "所以",
    "相關",
    "使用",
    "目前",
    "進行",
    "提供",
    "透過",
    "內容",
}


@dataclass
class ParagraphAnalysis:
    paragraph: Paragraph
    vector: list[float]


@dataclass
class ClusterState:
    member_indices: list[int]


@dataclass
class ProcessingResult:
    deck: Deck
    output_path: Path
    debug: DebugInfo | None = None


def resolve_repo_root() -> Path:
    return Path(__file__).resolve().parent.parent


def resolve_output_path() -> Path:
    return resolve_repo_root() / "frontend" / "public" / "deck.json"


def normalize_text(text: str) -> str:
    normalized = text.replace("\r\n", "\n").replace("\r", "\n").replace("\ufeff", "")
    return normalized.strip()


def clean_structural_prefix(line: str) -> str:
    stripped = line.strip()
    stripped = HEADING_RE.sub("", stripped)
    stripped = LIST_RE.sub("", stripped)
    return WHITESPACE_RE.sub(" ", stripped).strip()


def split_paragraphs(text: str) -> list[str]:
    blocks: list[str] = []
    current: list[str] = []

    def flush_current() -> None:
        if not current:
            return
        paragraph = WHITESPACE_RE.sub(" ", " ".join(current)).strip()
        if paragraph:
            blocks.append(paragraph)
        current.clear()

    for raw_line in text.split("\n"):
        line = raw_line.rstrip()
        if not line.strip():
            flush_current()
            continue

        cleaned_line = clean_structural_prefix(line)
        if not cleaned_line:
            continue

        is_boundary = bool(HEADING_RE.match(line) or LIST_RE.match(line))
        if is_boundary:
            flush_current()
            current.append(cleaned_line)
            flush_current()
            continue

        current.append(cleaned_line)

    flush_current()
    return blocks


def trim_text(text: str, limit: int) -> str:
    compact = WHITESPACE_RE.sub(" ", text).strip()
    if len(compact) <= limit:
        return compact
    return compact[: limit - 3].rstrip() + "..."


def build_summary(text: str) -> str:
    sentences = [segment.strip() for segment in SENTENCE_SPLIT_RE.split(text) if segment.strip()]
    summary = sentences[0] if sentences else text.strip()
    return trim_text(summary, SUMMARY_LIMIT)


def candidate_keywords(text: str) -> list[str]:
    candidates: list[str] = []
    seen: set[str] = set()

    def add_candidate(value: str) -> None:
        keyword = value.strip(" ,.;:!?-_/")
        keyword = WHITESPACE_RE.sub(" ", keyword).strip()
        if len(keyword) < 2:
            return
        lowered = keyword.lower()
        if lowered in ENGLISH_STOPWORDS or keyword in CHINESE_STOPWORDS:
            return
        if keyword not in seen:
            seen.add(keyword)
            candidates.append(keyword)

    for token in ENGLISH_TOKEN_RE.findall(text.lower()):
        if token not in ENGLISH_STOPWORDS:
            add_candidate(token)

    phrase_splits = re.split(r"[，。,、；;：:\n（）()\[\]{}<>《》「」『』]", text)
    for chunk in phrase_splits:
        cleaned = WHITESPACE_RE.sub(" ", chunk).strip()
        if not cleaned:
            continue
        if 2 <= len(cleaned) <= 12:
            add_candidate(cleaned)
            continue
        if len(cleaned) > 12:
            add_candidate(cleaned[:10])

    for block in CHINESE_BLOCK_RE.findall(text):
        if len(block) <= 8:
            add_candidate(block)
            continue
        for size in (4, 3):
            for start in range(0, len(block) - size + 1):
                add_candidate(block[start : start + size])
                if len(candidates) >= 12:
                    break
            if len(candidates) >= 12:
                break

    return candidates


def extract_keywords(text: str, max_keywords: int = 5) -> list[str]:
    ranking = Counter()
    order: dict[str, int] = {}

    for index, keyword in enumerate(candidate_keywords(text)):
        ranking[keyword] += 1
        order.setdefault(keyword, index)

    if not ranking:
        fallback = trim_text(text, 10)
        return [fallback] if fallback else ["重點"]

    sorted_keywords = sorted(
        ranking.items(),
        key=lambda item: (-item[1], order[item[0]], item[0]),
    )
    return [keyword for keyword, _ in sorted_keywords[:max_keywords]]


def embedding_features(text: str) -> list[str]:
    normalized = WHITESPACE_RE.sub(" ", text.lower()).strip()
    features: list[str] = []
    features.extend(ENGLISH_TOKEN_RE.findall(normalized))

    chinese_chars = "".join(char for char in normalized if "\u4e00" <= char <= "\u9fff")
    for width in (2, 3):
        for index in range(0, max(len(chinese_chars) - width + 1, 0)):
            features.append(chinese_chars[index : index + width])

    features.extend(candidate_keywords(normalized))
    return features or [normalized or "empty"]


def build_vector(text: str) -> list[float]:
    vector = [0.0] * VECTOR_SIZE

    for feature in embedding_features(text):
        digest = hashlib.sha1(feature.encode("utf-8")).digest()
        bucket = int.from_bytes(digest[:2], "big") % VECTOR_SIZE
        sign = 1.0 if digest[2] % 2 == 0 else -1.0
        weight = 1.0 + (digest[3] % 5) * 0.1
        vector[bucket] += sign * weight

    norm = math.sqrt(sum(value * value for value in vector))
    if norm == 0:
        vector[0] = 1.0
        norm = 1.0
    return [value / norm for value in vector]


def cosine_similarity(left: list[float], right: list[float]) -> float:
    return sum(a * b for a, b in zip(left, right))


def average_similarity(candidate: list[float], members: list[int], vectors: list[list[float]]) -> float:
    if not members:
        return 0.0
    total = sum(cosine_similarity(candidate, vectors[index]) for index in members)
    return total / len(members)


def analyse_paragraphs(text: str) -> list[ParagraphAnalysis]:
    paragraph_texts = split_paragraphs(text)
    if not paragraph_texts:
        raise ValueError("無法切分出任何段落：請確認輸入文字內容。")

    analyses: list[ParagraphAnalysis] = []
    for index, paragraph_text in enumerate(paragraph_texts):
        summary = build_summary(paragraph_text)
        keywords = extract_keywords(paragraph_text)
        paragraph = Paragraph(
            id=f"p{index + 1}",
            text=paragraph_text,
            summary=summary,
            keywords=keywords,
            sourceIndex=index,
        )
        analyses.append(ParagraphAnalysis(paragraph=paragraph, vector=build_vector(paragraph_text)))

    return analyses


def cluster_paragraphs(
    analyses: list[ParagraphAnalysis],
    threshold: float,
    max_topics: int,
) -> tuple[list[ClusterState], list[float | None]]:
    clusters: list[ClusterState] = []
    best_similarities: list[float | None] = []
    vectors = [analysis.vector for analysis in analyses]

    for paragraph_index, analysis in enumerate(analyses):
        if not clusters:
            clusters.append(ClusterState(member_indices=[paragraph_index]))
            best_similarities.append(None)
            continue

        scores = [
            average_similarity(analysis.vector, cluster.member_indices, vectors)
            for cluster in clusters
        ]
        best_cluster_index, best_score = max(
            enumerate(scores),
            key=lambda item: (item[1], -len(clusters[item[0]].member_indices), -item[0]),
        )

        should_join_cluster = best_score >= threshold or len(clusters) >= max_topics
        if should_join_cluster:
            clusters[best_cluster_index].member_indices.append(paragraph_index)
            best_similarities.append(round(best_score, 4))
        else:
            clusters.append(ClusterState(member_indices=[paragraph_index]))
            best_similarities.append(None)

    return clusters, best_similarities


def topic_title_for_members(members: list[ParagraphAnalysis]) -> str:
    keyword_counts = Counter()
    first_seen: dict[str, tuple[int, int]] = {}

    for paragraph in members:
        for position, keyword in enumerate(paragraph.paragraph.keywords):
            keyword_counts[keyword] += 1
            first_seen.setdefault(keyword, (paragraph.paragraph.sourceIndex, position))

    sorted_keywords = sorted(
        keyword_counts.items(),
        key=lambda item: (-item[1], first_seen[item[0]], item[0]),
    )
    chosen_keywords = [keyword for keyword, _ in sorted_keywords[:2]]
    if chosen_keywords:
        title = " / ".join(chosen_keywords)
        return trim_text(title, 24)

    return trim_text(members[0].paragraph.summary, 24)


def build_bullets(members: list[ParagraphAnalysis], max_bullets: int) -> list[str]:
    unique_bullets: list[str] = []
    seen: set[str] = set()

    for paragraph in members:
        bullet = trim_text(paragraph.paragraph.summary, SUMMARY_LIMIT)
        if bullet not in seen:
            seen.add(bullet)
            unique_bullets.append(bullet)

    desired_count = min(max_bullets, len(unique_bullets))
    if len(unique_bullets) >= 3:
        desired_count = min(max_bullets, max(3, min(5, len(unique_bullets))))

    selected = unique_bullets[:desired_count]
    return selected or [trim_text(members[0].paragraph.text, SUMMARY_LIMIT)]


def build_deck(
    analyses: list[ParagraphAnalysis],
    threshold: float,
    max_topics: int,
    max_bullets: int,
) -> tuple[Deck, DebugInfo]:
    clusters, best_similarities = cluster_paragraphs(analyses, threshold=threshold, max_topics=max_topics)

    sorted_clusters = sorted(
        clusters,
        key=lambda cluster: min(analyses[index].paragraph.sourceIndex for index in cluster.member_indices),
    )

    topics: list[Topic] = []
    cards: list[Card] = []
    paragraph_to_topic: dict[str, str] = {}

    for topic_index, cluster in enumerate(sorted_clusters, start=1):
        members = [analyses[index] for index in sorted(cluster.member_indices)]
        topic_id = f"t{topic_index}"
        title = topic_title_for_members(members)
        member_ids = [member.paragraph.id for member in members]
        topics.append(Topic(id=topic_id, title=title, memberIds=member_ids))

        for member_id in member_ids:
            paragraph_to_topic[member_id] = topic_id

        chunks: list[list[ParagraphAnalysis]]
        if len(members) > 8:
            midpoint = math.ceil(len(members) / 2)
            chunks = [members[:midpoint], members[midpoint:]]
        else:
            chunks = [members]

        for chunk_index, chunk in enumerate(chunks, start=1):
            card_title = title
            if len(chunks) == 2:
                suffix = "（上）" if chunk_index == 1 else "（下）"
                card_title = f"{title}{suffix}"
            cards.append(
                Card(
                    id=f"c{len(cards) + 1}",
                    topicId=topic_id,
                    title=card_title,
                    bullets=build_bullets(chunk, max_bullets=max_bullets),
                )
            )

    deck = Deck(
        paragraphs=[analysis.paragraph for analysis in analyses],
        topics=topics,
        cards=cards,
        stats=Stats(
            paragraphCount=len(analyses),
            topicCount=len(topics),
            cardCount=len(cards),
        ),
    )

    vectors = [analysis.vector for analysis in analyses]
    similarity_matrix = [
        [round(cosine_similarity(left, right), 4) for right in vectors]
        for left in vectors
    ]
    assignments = [
        DebugAssignment(
            paragraphId=analysis.paragraph.id,
            topicId=paragraph_to_topic[analysis.paragraph.id],
            similarity=best_similarities[index],
        )
        for index, analysis in enumerate(analyses)
    ]

    debug = DebugInfo(
        threshold=threshold,
        similarityMatrix=similarity_matrix,
        assignments=assignments,
    )
    return deck, debug


def write_deck_json(deck: Deck, output_path: Path) -> None:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(
        json.dumps(
            deck.model_dump(mode="json"),
            ensure_ascii=False,
            indent=2,
            sort_keys=True,
        )
        + "\n",
        encoding="utf-8",
    )


def process_request(request: ProcessRequest, output_path: Path | None = None) -> ProcessingResult:
    normalized_text = normalize_text(request.text)
    if len(normalized_text) > MAX_TEXT_LENGTH:
        raise ValueError(
            f"輸入過長：目前上限為 {MAX_TEXT_LENGTH} 字元，實際為 {len(normalized_text)}。"
        )

    analyses = analyse_paragraphs(normalized_text)
    deck, debug = build_deck(
        analyses,
        threshold=request.topic_threshold,
        max_topics=request.max_topics,
        max_bullets=request.max_bullets,
    )

    resolved_output_path = output_path or resolve_output_path()
    write_deck_json(deck, resolved_output_path)
    return ProcessingResult(deck=deck, output_path=resolved_output_path, debug=debug if request.debug else None)


def print_cli_success(result: ProcessingResult) -> None:
    print(f"OK 已成功輸出到：{result.output_path}", file=sys.stderr)
    print(f"  - 段落數：{result.deck.stats.paragraphCount}", file=sys.stderr)
    print(f"  - 主題數：{result.deck.stats.topicCount}", file=sys.stderr)
    print(f"  - 卡片數：{result.deck.stats.cardCount}", file=sys.stderr)
