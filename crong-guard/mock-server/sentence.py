"""3.2.4 split_sentences: 본문을 문장 구간 [(start, end)]으로 나눈다 (Python 문자 위치, end 미포함).

'.', '?', '!'(여러 개 연속 가능, 닫는 따옴표·괄호 포함) 뒤에 공백·줄바꿈 또는 글 끝이 오면 나눈다.
줄바꿈에서도 나눈다. 확장 프로그램이 문단 경계에만 줄바꿈을 넣어 보내므로 줄바꿈은 문단 경계다.
구간의 앞뒤 공백은 뺀다(하이라이트가 공백까지 칠하지 않게). 폭 없는 공백(U+200B, U+FEFF)도 공백으로 본다.
블로그 에디터가 빈 문단에 넣는 문자라, 빼지 않으면 빈 문장이 생긴다.
"""
import re

_BLANK = "\u200b\ufeff"


def _blank(ch):
    return ch.isspace() or ch in _BLANK


_SENT = re.compile(r"[^\n]+?(?:[.?!]+[”’\"')\]]*(?=\s|$)|$)", re.M)


def split_sentences(text):
    out = []
    for m in _SENT.finditer(text):
        s, e = m.start(), m.end()
        while s < e and _blank(text[s]):
            s += 1
        while e > s and _blank(text[e - 1]):
            e -= 1
        if s < e:
            out.append((s, e))
    return out


def _check():
    t = "우리 엄마는 김영희고 부산 살아요. 연락은 010-1234-5678로 주세요!\n두 번째 문단\n\n  \"정말?\" 그래."
    got = [t[s:e] for s, e in split_sentences(t)]
    assert got == ["우리 엄마는 김영희고 부산 살아요.", "연락은 010-1234-5678로 주세요!", "두 번째 문단", "\"정말?\"", "그래."], got
    # 소수점·이메일의 점에서는 나누지 않는다
    assert [t2 for t2 in map(lambda x: "키 175.5cm, a.b@c.com 입니다."[x[0]:x[1]], split_sentences("키 175.5cm, a.b@c.com 입니다."))] == [
        "키 175.5cm, a.b@c.com 입니다."]
    assert split_sentences("") == [] and split_sentences(" \n ") == []
    assert split_sentences("\u200b\n첫 문장\n\u200b") == [(2, 6)]


if __name__ == "__main__":
    _check()
    print("sentence 검사 통과")
