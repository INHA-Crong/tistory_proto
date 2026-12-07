"""모델 완성 전에 쓰는 가짜 탐지기.

실제 pipeline.analyze(text)와 같은 입출력 스키마(설계서 3.2.3)를 따른다.
- 위치(start, end)는 브라우저 문자열 기준(UTF-16 코드 단위)
- 모델이 없으므로 정규식, 이름 목록, 가족 호칭 목록으로만 찾는다 (정확도 목적이 아님)
"""
import re
from itertools import accumulate

NAMES = ["홍길동", "김철수", "김영희", "이민지", "박서준"]
FAMILY = ["엄마", "아빠", "어머니", "아버지", "남편", "아내", "딸", "아들", "할머니", "할아버지", "외동"]

# (유형, 정규식, 우선순위). 숫자가 작을수록 겹칠 때 우선한다.
PATTERNS = [
    ("주민등록번호", re.compile(r"(?<!\d)\d{6}[-\s]?[1-4]\d{6}(?!\d)"), 0),
    ("전화번호", re.compile(r"(?<![\d-])(?:01[016789]|0\d{1,2})[-.\s]?\d{3,4}[-.\s]?\d{4}(?![\d-])"), 1),
    ("이메일", re.compile(r"[\w.%+-]+@[\w.-]+\.[A-Za-z]{2,}"), 2),
    ("여권번호", re.compile(r"(?<![A-Za-z0-9])[A-Z]\d{8}(?![A-Za-z0-9])"), 3),
    ("생년월일", re.compile(r"\d{4}\s?년\s?\d{1,2}\s?월\s?\d{1,2}\s?일"), 4),
    ("성명", re.compile("|".join(NAMES)), 5),
    ("가족정보", re.compile("|".join(FAMILY)), 6),
    ("주소", re.compile(r"[가-힣]{2,}(?:특별시|광역시|시|도)\s?[가-힣]{1,}(?:구|군|시)(?:\s?[가-힣0-9]+(?:동|읍|면|로|길))*"), 7),
]


def split_sentences(text):
    """'.', '?', '!' 뒤에 공백이나 글 끝이 오면 나누고, 줄바꿈에서도 나눈다. (코드포인트 위치)"""
    spans = []
    n = len(text)
    start = 0
    i = 0
    while i < n:
        c = text[i]
        if c == "\n":
            if i > start:
                spans.append((start, i))
            start = i + 1
            i += 1
            continue
        if c in ".?!":
            j = i
            while j + 1 < n and text[j + 1] in ".?!":
                j += 1
            k = j + 1
            while k < n and text[k] in "\"'”’)」』]":
                k += 1
            if k >= n or text[k].isspace():
                spans.append((start, k))
                while k < n and text[k] in " \t\r":
                    k += 1
                start = k
                i = k
                continue
            i = j + 1
            continue
        i += 1
    if start < n:
        spans.append((start, n))
    out = []
    for a, b in spans:
        seg = text[a:b]
        lead = len(seg) - len(seg.lstrip())
        trail = len(seg) - len(seg.rstrip())
        if b - trail > a + lead:
            out.append((a + lead, b - trail))
    return out


def analyze(text):
    found = []
    for typ, rx, prio in PATTERNS:
        for m in rx.finditer(text):
            found.append((prio, m.start(), m.end(), typ, m.group(0)))
    found.sort(key=lambda f: (f[0], f[1]))
    taken = []
    for f in found:  # 겹치면 우선순위가 높은 것만 남긴다
        if all(f[2] <= t[1] or f[1] >= t[2] for t in taken):
            taken.append(f)
    taken.sort(key=lambda f: f[1])

    # 코드포인트 위치 -> UTF-16 위치 (서버 응답은 브라우저 기준이어야 한다)
    u16 = [0] + list(accumulate(2 if ord(c) > 0xFFFF else 1 for c in text))

    detections = [
        {
            "type": typ,
            "text": s,
            "start": u16[a],
            "end": u16[b],
            "source": "regex" if typ in ("주민등록번호", "전화번호", "이메일", "여권번호") else "model",
            **({} if typ in ("주민등록번호", "전화번호", "이메일", "여권번호") else {"confidence": 0.9}),
        }
        for _, a, b, typ, s in taken
    ]
    sentences = []
    for a, b in split_sentences(text):
        contains = any(t[1] < b and t[2] > a for t in taken)
        sentences.append({"start": u16[a], "end": u16[b], "contains": contains})
    return {"sentences": sentences, "detections": detections, "partial": False, "warnings": []}
