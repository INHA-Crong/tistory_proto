"""로컬 모델 서버 (FastAPI). 설계서 3.2.3의 POST /analyze.

실행:  uvicorn server:app --port 8000
탐지기 선택:  PG_ANALYZER=mock (기본) | pipeline  (pipeline은 같은 폴더의 pipeline.py에서 analyze를 가져온다)
선택 환경 변수:  PG_ALLOWED_ORIGIN=chrome-extension://<확장 ID>  (설정하면 Origin이 다른 요청은 403)

원문 취급: 본문, 탐지 문자열, 위치는 저장하지도 로그에 남기지도 않는다 (설계서 3.2.8).
"""
import logging
import os
import time
from collections import Counter
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

MAX_CHARS = 10000
MODE = os.environ.get("PG_ANALYZER", "mock")
ALLOWED_ORIGIN = os.environ.get("PG_ALLOWED_ORIGIN", "")

if MODE == "pipeline":
    import pipeline  # 정규식 + 모델 탐지 흐름 (pipeline.py)
    from pipeline import analyze as run_analyze  # pipeline.analyze(text) -> dict

    # 서버 시작 시 한 번 불러온다. 실패해도 서버는 뜨고, 정규식 결과만 partial=true로 응답한다
    MODEL_LOADED = pipeline.load(os.environ.get("PG_MODEL_DIR", str(Path(__file__).parent / "model" / "models" / "v4_s0")))
else:
    from analyzer_mock import analyze as run_analyze

log = logging.getLogger("pg")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)


class AnalyzeRequest(BaseModel):
    text: str
    platform: str


@app.exception_handler(RequestValidationError)
async def on_validation_error(_request: Request, _exc: RequestValidationError):
    # 기본 422 응답에는 입력값이 들어가므로 쓰지 않는다
    return JSONResponse({"error": "bad_request"}, status_code=422)


@app.exception_handler(Exception)
async def on_error(_request: Request, exc: Exception):
    log.error("internal error: %s", type(exc).__name__)  # 예외 메시지에 본문이 섞일 수 있어 종류만 남긴다
    return JSONResponse({"error": "internal"}, status_code=500)


@app.post("/analyze")
def analyze(req: AnalyzeRequest, request: Request):
    if ALLOWED_ORIGIN and request.headers.get("origin") != ALLOWED_ORIGIN:
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if len(req.text) > MAX_CHARS:
        return JSONResponse({"error": "too_long"}, status_code=413)
    t0 = time.perf_counter()
    res = run_analyze(req.text)
    ms = round((time.perf_counter() - t0) * 1000)
    counts = Counter(d["type"] for d in res.get("detections", []))
    # 남기는 것: 시각, 응답 시간, 글자 수, 유형별 개수, partial. 본문과 문자열은 남기지 않는다.
    log.info("analyze ms=%d chars=%d counts=%s partial=%s", ms, len(req.text), dict(counts), res.get("partial", False))
    return res


@app.get("/health")
def health():
    return {"ok": True, "analyzer": MODE, **({"model_loaded": MODEL_LOADED} if MODE == "pipeline" else {})}


@app.get("/demo")
def demo():
    return FileResponse(Path(__file__).parent / "demo.html")
