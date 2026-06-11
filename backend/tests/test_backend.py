from __future__ import annotations

import json
from pathlib import Path
import sys

from fastapi.testclient import TestClient

sys.path.append(str(Path(__file__).resolve().parents[1]))

from api import app
from pipeline import process_request
from schemas import ProcessRequest


def test_process_request_writes_deck_json(tmp_path: Path) -> None:
    request = ProcessRequest(
        text=(
            "# 產品方向\n"
            "AI 助理協助整理會議內容，讓團隊更快回顧重點。\n\n"
            "- 自動摘要會議記錄\n"
            "- 提供關鍵詞與行動項目\n\n"
            "部署時需要注意權限、日誌與成本控管。"
        ),
        debug=True,
        max_bullets=4,
    )
    output_path = tmp_path / "frontend" / "public" / "deck.json"

    result = process_request(request, output_path=output_path)

    assert output_path.exists()
    payload = json.loads(output_path.read_text(encoding="utf-8"))
    assert payload["stats"]["paragraphCount"] == len(payload["paragraphs"])
    assert payload["stats"]["topicCount"] == len(payload["topics"])
    assert payload["stats"]["cardCount"] == len(payload["cards"])
    assert payload["paragraphs"][0]["id"] == "p1"
    assert all(1 <= len(card["bullets"]) <= 4 for card in payload["cards"])
    assert result.debug is not None
    assert result.debug.assignments[0].paragraphId == "p1"


def test_large_topic_is_split_into_two_cards(tmp_path: Path) -> None:
    paragraphs = "\n".join(f"- 資安檢查項目 {index} 需要確認日誌與權限" for index in range(1, 10))
    request = ProcessRequest(
        text=paragraphs,
        topic_threshold=0.0,
        max_topics=2,
        max_bullets=5,
    )

    result = process_request(request, output_path=tmp_path / "deck.json")

    assert result.deck.stats.paragraphCount == 9
    assert result.deck.stats.topicCount == 1
    assert result.deck.stats.cardCount == 2
    assert result.deck.cards[0].title.endswith("（上）")
    assert result.deck.cards[1].title.endswith("（下）")


def test_api_rejects_blank_text() -> None:
    client = TestClient(app)

    response = client.post("/api/process", json={"text": "   "})

    assert response.status_code == 400
    assert "輸入為空" in response.json()["detail"]
