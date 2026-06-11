from __future__ import annotations

from pydantic import BaseModel, Field, field_validator


class Paragraph(BaseModel):
    id: str
    text: str
    summary: str
    keywords: list[str]
    sourceIndex: int


class Topic(BaseModel):
    id: str
    title: str
    memberIds: list[str]


class Card(BaseModel):
    id: str
    topicId: str
    title: str
    bullets: list[str]


class Stats(BaseModel):
    paragraphCount: int
    topicCount: int
    cardCount: int


class Deck(BaseModel):
    paragraphs: list[Paragraph]
    topics: list[Topic]
    cards: list[Card]
    stats: Stats


class DebugAssignment(BaseModel):
    paragraphId: str
    topicId: str
    similarity: float | None = None


class DebugInfo(BaseModel):
    threshold: float
    similarityMatrix: list[list[float]]
    assignments: list[DebugAssignment]


class ProcessRequest(BaseModel):
    text: str = Field(..., description="輸入的純文字字串")
    topic_threshold: float = Field(0.75, description="分群閾值")
    max_topics: int = Field(5, description="最大主題數")
    max_bullets: int = Field(5, description="每卡摘要數上限")
    debug: bool = Field(False, description="是否回傳除錯資訊")

    @field_validator("text")
    @classmethod
    def validate_text(cls, value: str) -> str:
        if not value or not value.strip():
            raise ValueError("輸入為空：請提供非空的純文字字串。")
        return value

    @field_validator("topic_threshold")
    @classmethod
    def validate_topic_threshold(cls, value: float) -> float:
        if value < 0.0 or value > 1.0:
            raise ValueError("topic_threshold 超出範圍：請提供 0.0 到 1.0 之間的數值。")
        return value

    @field_validator("max_topics")
    @classmethod
    def validate_max_topics(cls, value: int) -> int:
        if value < 1 or value > 10:
            raise ValueError("max_topics 超出範圍：請提供 1 到 10 之間的整數。")
        return value

    @field_validator("max_bullets")
    @classmethod
    def validate_max_bullets(cls, value: int) -> int:
        if value < 1 or value > 5:
            raise ValueError("max_bullets 超出範圍：請提供 1 到 5 之間的整數。")
        return value


class ProcessResponse(BaseModel):
    success: bool
    message: str
    deck: Deck
    stats: Stats
    outputPath: str
    debug: DebugInfo | None = None
