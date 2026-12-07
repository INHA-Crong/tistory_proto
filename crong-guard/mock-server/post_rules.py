"""3.2.7 후처리: merge_adjacent, post_rules, merge, to_utf16, mark_sentences.

모델 구간은 (start, end, 유형 코드, 신뢰도), 정규식 구간은 (start, end, 한글 유형)이고 위치는 Python 문자 위치다.
"""
import re

from model_infer import KO

# 오탐 제외 규칙 4개. 앞의 3개는 사전 실험(pilots/fp_rules.py)에서 잰 것과 같은 정규식이다.
# 모델이 이름 끝 글자를 빼고 잡는 경우("정영욱 작가님"에서 "정영")도 걸리게 한 글자를 허용한다. 그 글자가 조사면("김민수가 작가가") 허용하지 않는다.
TITLE = re.compile(r"^(?![가는은이를을와과의도]\s)[가-힣]?\s?(작가|배우|감독|가수|선수|의원|대통령|교수|장군|박사|기자|대표|회장|화백|시인)")
CREDIT = re.compile(r"(옮긴이|지은이|저자|역자|글|그림)(은|는|:)?\s?$")
QUOTE = re.compile(r"^\s?(의\s?)?[『「《<]")
BIZ = re.compile(r"위치한|위치해|매장|카페|식당|꽃집|전시관|박물관|찾아주세|영업|오픈|본점|지점|역점|주소\s?:")
# 생년월일은 연·월·일이 모두 있어야 한다(3.2.6.3). 숫자 3묶음, "년 … 월 … 일" 표기(한글 숫자 포함), 6·8자리 숫자.
_DATE3 = re.compile(r"\d{2,4}\s*[.\-/년]\s*\d{1,2}\s*[.\-/월]\s*\d{1,2}")
_DATE_KO = re.compile(r"년.*월.*일")
_DATE_DIGITS = re.compile(r"\d{6}|\d{8}")


def merge_adjacent(spans, text):
    """같은 유형 구간 사이가 공백뿐이면 합친다(예: "창원시 성산구 중앙동")."""
    out = []
    for s, e, t, c in sorted(spans):
        if out and out[-1][2] == t and not text[out[-1][1]:s].strip():
            ps, _, _, pc = out[-1]
            out[-1] = (ps, e, t, min(pc, c))
        else:
            out.append((s, e, t, c))
    return out


def _full_date(s):
    return bool(_DATE3.search(s) or _DATE_KO.search(s) or _DATE_DIGITS.fullmatch(s.strip()))


def _rule(text, sent, s, e, t):
    """구간을 지울 규칙 이름. 해당 없으면 None."""
    if t == "NAME" and (TITLE.search(text[e:e + 6]) or CREDIT.search(text[max(0, s - 8):s])):
        return "직함·저자"
    if t == "NAME" and QUOTE.search(text[e:e + 4]):
        return "책 제목"
    if t == "ADDRESS" and BIZ.search(sent):
        return "영업 단서"
    if t == "BIRTH" and not _full_date(text[s:e]):
        return "생년월일 형식"
    return None


def post_rules(spans, text, sentences):
    """오탐 제외 규칙 4개를 적용한다. 영업 단서는 구간이 속한 문장 안에서 찾는다."""
    def sent_of(s):
        for a, b in sentences:
            if a <= s < b:
                return text[a:b]
        return ""
    return [x for x in spans if _rule(text, sent_of(x[0]), x[0], x[1], x[2]) is None]


def merge(regex_spans, model_spans, text):
    """합집합. 위치가 겹치면 정규식 결과를 남긴다(FR-03 예외 2). 반환: 탐지 항목(Python 위치)."""
    items = [{"type": t, "text": text[s:e], "start": s, "end": e, "source": "regex"} for s, e, t in regex_spans]
    for s, e, t, c in model_spans:
        if not any(s < r[1] and r[0] < e for r in regex_spans):
            items.append({"type": KO[t], "text": text[s:e], "start": s, "end": e, "source": "model", "confidence": c})
    return sorted(items, key=lambda d: (d["start"], d["end"]))


def mark_sentences(sentences, items):
    """탐지 항목이 하나라도 있는 문장은 포함으로 표시한다(FR-03 상세 6)."""
    return [{"start": a, "end": b, "contains": any(a < d["end"] and d["start"] < b for d in items)} for a, b in sentences]


def to_utf16(text, *lists):
    """Python 문자 위치를 브라우저 기준(UTF-16 코드 단위) 위치로 바꾼다. start·end가 있는 dict 목록들을 제자리에서 고친다."""
    pos, n = [0], 0
    for ch in text:
        n += 2 if ord(ch) > 0xFFFF else 1
        pos.append(n)
    for lst in lists:
        for d in lst:
            d["start"], d["end"] = pos[d["start"]], pos[d["end"]]
    return lists


def _check():
    t = "창원시 성산구 중앙동"
    assert merge_adjacent([(0, 3, "ADDRESS", 0.9), (4, 7, "ADDRESS", 0.8), (8, 11, "ADDRESS", 0.95)], t) == [(0, 11, "ADDRESS", 0.8)]
    assert merge_adjacent([(0, 3, "ADDRESS", 0.9), (4, 7, "NAME", 0.8)], t) == [(0, 3, "ADDRESS", 0.9), (4, 7, "NAME", 0.8)]

    t = "정영욱 작가님 책을 읽었다. 우리 엄마 김영희는 『책』을 썼다. 성수동에 위치한 카페에 갔다. 우리 집은 성수동이다."
    from sentence import split_sentences
    sents = split_sentences(t)
    at = lambda w, k=0: (lambda i: (i, i + len(w)))(t.find(w, k))
    s3 = at("성수동")
    sp = [(*at("정영욱"), "NAME", 0.9), (*at("김영희"), "NAME", 0.9), (*s3, "ADDRESS", 0.9), (*at("성수동", s3[1]), "ADDRESS", 0.9)]
    kept = [t[s:e] for s, e, _, _ in post_rules(sp, t, sents)]
    assert kept == ["김영희", "성수동"], kept  # 김영희 뒤는 '는'이라 책 제목 규칙에 안 걸림, 둘째 성수동은 영업 단서 없음
    t4 = "정영욱 작가님 책을 샀고, 친구 김민수가 작가가 꿈이래요."
    sp4 = [(t4.find("정영"), t4.find("정영") + 2, "NAME", 0.9), (t4.find("김민수"), t4.find("김민수") + 3, "NAME", 0.9)]
    assert [t4[a:b] for a, b, _, _ in post_rules(sp4, t4, split_sentences(t4))] == ["김민수"]
    t2 = "옮긴이 김철수, 그의 책"
    assert post_rules([(4, 7, "NAME", 0.9)], t2, split_sentences(t2)) == []
    t3 = "김철수 『여름』"
    assert post_rules([(0, 3, "NAME", 0.9)], t3, split_sentences(t3)) == []

    for s, ok in [("1995년 3월 5일", True), ("95.03.05", True), ("구십오년 삼월 오일", True), ("950305", True),
                  ("2020년 3월", False), ("3월 5일", False), ("1995년", False)]:
        assert _full_date(s) == ok, s

    t = "😊 010-1234-5678 김영희"
    items = merge([(2, 15, "전화번호")], [(3, 8, "PHONE", 0.7), (16, 19, "NAME", 0.9)], t)
    assert [(d["type"], d["source"]) for d in items] == [("전화번호", "regex"), ("성명", "model")]
    sents = mark_sentences([(0, 19)], items)
    to_utf16(t, items, sents)
    assert (items[0]["start"], items[0]["end"], items[1]["start"], sents[0]["end"]) == (3, 16, 17, 20)
    assert sents[0]["contains"] is True


if __name__ == "__main__":
    _check()
    print("post_rules 검사 통과")
