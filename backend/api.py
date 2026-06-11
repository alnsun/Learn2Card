from __future__ import annotations

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

try:
    from .pipeline import process_request
    from .schemas import ProcessRequest, ProcessResponse
except ImportError:
    from pipeline import process_request
    from schemas import ProcessRequest, ProcessResponse


def validation_message_from_errors(errors: list[dict]) -> str:
    messages: list[str] = []
    for error in errors:
        message = error.get("msg", "請確認輸入參數。")
        if message.startswith("Value error, "):
            message = message.replace("Value error, ", "", 1)
        location = ".".join(str(part) for part in error.get("loc", []) if part != "body")
        if location:
            messages.append(f"{location}: {message}")
        else:
            messages.append(message)
    return "；".join(messages) if messages else "請確認輸入參數。"


app = FastAPI(title="Deck Processing API", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(RequestValidationError)
async def request_validation_handler(_: Request, exc: RequestValidationError) -> JSONResponse:
    return JSONResponse(
        status_code=400,
        content={"detail": validation_message_from_errors(exc.errors())},
    )


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/api/process", response_model=ProcessResponse, response_model_exclude_none=True)
async def process_endpoint(request: ProcessRequest) -> ProcessResponse:
    try:
        result = process_request(request)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"處理失敗：{exc}") from exc

    return ProcessResponse(
        success=True,
        message="處理完成。",
        deck=result.deck,
        stats=result.deck.stats,
        outputPath=str(result.output_path),
        debug=result.debug,
    )
