"""3.2.2 처리 흐름 전체: analyze(text) -> 3.2.3 응답 dict.

입력 수신 -> 문장 분리 -> 탐지(정규식, 모델) -> 후처리 -> 출력.
모델 로딩·추론에 실패하면 모델을 건너뛰고 정규식 결과만으로 후처리하며 partial=True로 둔다(3.2.8).
본문 길이 제한(413)과 요청 기록(글자 수, 유형별 개수, partial, 처리 시간)은 server.py가 맡는다. 본문과 탐지 문자열은 로그에 남기지 않는다.
사용: BP_MODEL_DIR=모델 폴더 python3 pipeline.py  (글을 입력해 시험)
"""
import logging
import os
import sys

import model_infer as M
import post_rules as P
import regex_detector as R
from sentence import split_sentences

WARN_PARTIAL = "일부 유형을 탐지하지 못했습니다."
log = logging.getLogger("detector")
_model = None  # 서버 시작 시 load()로 한 번만 불러온다


def load(path=None):
    """모델을 불러 둔다. 실패해도 예외를 올리지 않고 None으로 두어, 이후 요청은 정규식만으로 응답한다."""
    global _model
    path = path or os.environ.get("BP_MODEL_DIR")
    try:
        _model = M.load_model(path) if path else None
    except Exception:
        log.exception("모델 로딩 실패")
        _model = None
    return _model is not None


def analyze(text):
    sentences = split_sentences(text)
    regex_spans = R.find(text)
    model_spans, partial = [], _model is None
    if _model is not None:
        try:
            offs, probs = M.predict(_model, text)
            model_spans = M.decode(offs, probs, _model["labels"], _model["thresholds"])
            model_spans = P.merge_adjacent(model_spans, text)
            model_spans = P.post_rules(model_spans, text, sentences)
        except Exception:
            log.exception("모델 추론 실패")
            model_spans, partial = [], True
    items = P.merge(regex_spans, model_spans, text)
    sents = P.mark_sentences(sentences, items)
    P.to_utf16(text, items, sents)
    return {"sentences": sents, "detections": items, "partial": partial, "warnings": [WARN_PARTIAL] if partial else []}


def _check():
    """모델 없이(정규식만) 흐름 전체를 확인한다."""
    global _model
    saved, _model = _model, None
    try:
        r = analyze("우리 엄마는 김영희고 부산 살아요. 연락은 010-1234-5678로 주세요.")
        assert r["partial"] is True and r["warnings"] == [WARN_PARTIAL]
        assert [(d["type"], d["text"], d["source"]) for d in r["detections"]] == [("전화번호", "010-1234-5678", "regex")]
        assert [s["contains"] for s in r["sentences"]] == [False, True]
        assert analyze("") == {"sentences": [], "detections": [], "partial": True, "warnings": [WARN_PARTIAL]}
    finally:
        _model = saved


if __name__ == "__main__":
    _check()
    print("pipeline 검사 통과 (정규식만)")
    if load():
        import json
        print("모델 불러옴. 글을 붙여넣고 빈 줄에서 Enter. 끝내려면 Ctrl+D.")
        buf = []
        for line in sys.stdin:
            if line.strip():
                buf.append(line.rstrip("\n"))
            elif buf:
                print(json.dumps(analyze("\n".join(buf)), ensure_ascii=False, indent=1))
                buf = []
