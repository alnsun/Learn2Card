from __future__ import annotations

import argparse
import sys

from pydantic import ValidationError

try:
    from .pipeline import print_cli_success, process_request
    from .schemas import ProcessRequest
except ImportError:
    from pipeline import print_cli_success, process_request
    from schemas import ProcessRequest


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="將純文字內容整理為卡片 deck.json。")
    parser.add_argument("--text", required=True, help="輸入的純文字字串")
    parser.add_argument(
        "--topic-threshold",
        type=float,
        default=0.75,
        help="分群閾值，範圍 0.0 到 1.0",
    )
    parser.add_argument(
        "--max-topics",
        type=int,
        default=5,
        help="最大主題數，範圍 1 到 10",
    )
    parser.add_argument(
        "--max-bullets",
        type=int,
        default=5,
        help="每張卡片 bullets 上限，範圍 1 到 5",
    )
    parser.add_argument("--debug", action="store_true", help="輸出除錯資訊")
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()

    try:
        request = ProcessRequest(
            text=args.text,
            topic_threshold=args.topic_threshold,
            max_topics=args.max_topics,
            max_bullets=args.max_bullets,
            debug=args.debug,
        )
        result = process_request(request)
        print_cli_success(result)
        return 0
    except ValidationError as exc:
        first_error = exc.errors()[0]
        message = first_error.get("msg", "請確認輸入參數。")
        if message.startswith("Value error, "):
            message = message.replace("Value error, ", "", 1)
        print(message, file=sys.stderr)
        return 1
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except Exception as exc:
        print(f"處理失敗：{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
