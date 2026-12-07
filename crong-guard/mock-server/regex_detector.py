"""FR-03 정규식 탐지: 주민등록번호, 여권번호, 전화번호, 이메일.
"""
import re

# 앞뒤에 숫자·영문·하이픈이 붙거나 "숫자 공백"으로 이어지면 계좌·카드·여권번호 같은 더 긴 번호의 일부이므로 제외
_N = r"(?<![\dA-Za-z-])(?<!\d[\s.])"
_E = r"(?![\d-])(?![\s.]\d)"

PATTERNS = {
    # 앞 6자리 생년월일 + 성별/세대 1~4. 5~8은 외국인등록번호라 명세 범위(주민등록번호) 밖. 검증은 아래 _valid_rrn.
    "주민등록번호": re.compile(_N + r"(\d{2})(\d{2})(\d{2})[-\s.]?([1-4])\d{6}" + _E),
    # 휴대전화, 지역번호 유선전화, 인터넷전화(070), 대표번호(15xx~18xx)
    "전화번호": re.compile(
        _N + r"(?:01[016789][-\s.]?\d{3,4}[-\s.]?\d{4}"
        r"|0(?:2|[3-6][1-5]|70)[-\s.]?\d{3,4}[-\s.]?\d{4}"
        r"|1[5-8]\d{2}[-\s.]?\d{4})" + _E
    ),
    "이메일": re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*\.[A-Za-z]{2,}"),
    # 구형: 영문 1 + 숫자 8 / 신형(2021~): 영문 1 + 숫자 3 + 영문 1 + 숫자 4
    "여권번호": re.compile(r"(?<![A-Za-z0-9])[A-Z](?:\d{8}|\d{3}[A-Z]\d{4})(?![A-Za-z0-9])"),
}
PRIORITY = ["주민등록번호", "전화번호", "이메일", "여권번호"]  # 겹치면 앞의 것을 남긴다


def _valid_rrn(m):
    mm, dd = int(m.group(2)), int(m.group(3))
    return 1 <= mm <= 12 and 1 <= dd <= 31


def find(text):
    """[(start, end, 유형)] Python 문자 위치. 파이프라인은 이걸 쓰고 UTF-16 변환은 마지막에 한 번 한다(3.2.7)."""
    found = []
    for typ in PRIORITY:
        for m in PATTERNS[typ].finditer(text):
            if typ == "주민등록번호" and not _valid_rrn(m):
                continue
            found.append((m.start(), m.end(), typ))
    found.sort(key=lambda x: (PRIORITY.index(x[2]), x[0]))
    kept = []
    for s, e, typ in found:
        if not any(s < ke and ks < e for ks, ke, _ in kept):
            kept.append((s, e, typ))
    kept.sort()
    return kept


def _check():
    got = lambda t: [(typ, t[s:e]) for s, e, typ in find(t)]
    assert got("연락은 010-1234-5678로 주세요.") == [("전화번호", "010-1234-5678")]
    assert got("전화 01012345678, 02-123-4567, 031 123 4567, 1588-1234") == [
        ("전화번호", "01012345678"), ("전화번호", "02-123-4567"), ("전화번호", "031 123 4567"), ("전화번호", "1588-1234")]
    assert got("메일은 abc123@example.com입니다.") == [("이메일", "abc123@example.com")]
    assert got("a.b@mail.co.kr 로 보내") == [("이메일", "a.b@mail.co.kr")]
    assert got("주민번호 900101-1234567 입니다") == [("주민등록번호", "900101-1234567")]
    assert got("M12345678 과 M123A4567") == [("여권번호", "M12345678"), ("여권번호", "M123A4567")]
    # 주민번호 안의 숫자열은 전화번호로 중복 탐지하지 않는다
    assert [t for t, _ in got("9001011234567")] == ["주민등록번호"]
    # 오탐 방지
    assert got("가격은 12,345원, 날짜 2026.10.07, 4자리 1234") == []
    assert got("월은 13월이라 901301-1234567 은 아님") == []
    assert got("계좌 1234567890123456 은 숫자만") == []
    assert got("기업은행 254-1515-3656-78") == []  # 계좌번호 안의 15xx-xxxx
    assert got("카드 9411 1799 7702 1336 이걸로") == []
    assert got("여권 번호가 M15660145인데") == [("여권번호", "M15660145")]
    assert got("외국인등록번호 900330-6514851") == []
    assert got("인터넷전화 070-2694-1847") == [("전화번호", "070-2694-1847")]


if __name__ == "__main__":
    _check()
    print("모든 검사 통과")
