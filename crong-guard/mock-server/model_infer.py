"""3.2.4·3.2.6·3.2.7 모델 쪽: 토큰화, 입력 분할, 추론, 임계값 디코딩.

입력은 본문 단위다. 본문 전체를 토큰화해 512토큰 분할 단위로 나누고 이웃끼리 128토큰을 겹친다.
겹친 토큰은 분할 단위의 가장자리에서 더 먼 쪽의 예측을 쓴다.
위치는 모두 Python 문자 위치(end 미포함)이고, UTF-16 변환은 후처리 마지막에 한다.
"""
import json
import os

import torch

MAXLEN, OVERLAP = 512, 128
# 라벨 순서는 학습과 추론이 같아야 한다. 학습 때 config.id2label에 저장하고 추론은 그것을 읽는다.
TYPES = ["NAME", "ADDRESS", "BIRTHPLACE", "GENDER", "FAMILY", "BIRTH", "RRN", "PASSPORT", "PHONE", "EMAIL"]
LABELS = ["O"] + [f"{p}-{t}" for t in TYPES for p in "BI"]  # 21개
KO = {"NAME": "성명", "ADDRESS": "주소", "BIRTHPLACE": "출생지", "GENDER": "성별", "FAMILY": "가족정보",
      "BIRTH": "생년월일", "RRN": "주민등록번호", "PASSPORT": "여권번호", "PHONE": "전화번호", "EMAIL": "이메일"}
DEFAULT_THRESHOLD = 0.5
DEVICE = os.environ.get("BP_DEVICE", "cpu")  # 3.2.9: CPU 추론이 기본


def tokenize(tok, text):
    """본문 -> (토큰 ID 목록, offset 목록). 특수 토큰은 넣지 않는다.
    토큰이 앞 공백을 품는 토크나이저도 있어서 시작 위치를 공백 뒤로 옮긴다."""
    enc = tok(text, add_special_tokens=False, return_offsets_mapping=True)
    offs = []
    for s, e in enc["offset_mapping"]:
        while s < e and text[s].isspace():
            s += 1
        offs.append((s, e))
    return enc["input_ids"], offs


def split_input(n_tokens):
    """토큰 수 -> 분할 단위의 [시작, 끝) 목록. 각 단위는 앞뒤 특수 토큰을 넣어 MAXLEN 이하."""
    body, step = MAXLEN - 2, MAXLEN - 2 - OVERLAP
    out, i = [], 0
    while True:
        out.append((i, min(i + body, n_tokens)))
        if i + body >= n_tokens:
            return out
        i += step


def load_model(path):
    """서버 시작 시 한 번 부른다(3.2.9). 반환: dict(tok, model, labels, thresholds)."""
    from transformers import AutoModelForTokenClassification, AutoTokenizer
    tok = AutoTokenizer.from_pretrained(path)
    model = AutoModelForTokenClassification.from_pretrained(path).to(DEVICE).eval()
    labels = [model.config.id2label[i] for i in range(model.config.num_labels)]
    if labels[0] != "O":
        raise ValueError(f"라벨 이름이 없는 모델이다(id2label={labels[:3]}...). detector/train.py로 학습한 모델을 쓴다.")
    th_path = os.path.join(path, "thresholds.json")
    thresholds = json.load(open(th_path, encoding="utf-8")) if os.path.exists(th_path) else {}
    return {"tok": tok, "model": model, "labels": labels, "thresholds": thresholds}


@torch.no_grad()
def predict(m, text, batch_size=8):
    """본문 -> (offset 목록, 토큰별 확률 [N, 라벨 수]). 겹친 토큰은 가장자리에서 먼 단위의 확률을 쓴다."""
    tok, model = m["tok"], m["model"]
    ids, offs = tokenize(tok, text)
    probs = torch.zeros(len(ids), len(m["labels"]))
    if not ids:
        return offs, probs
    dev = next(model.parameters()).device  # 학습 중 평가(GPU)와 서버(CPU) 모두 모델이 있는 장치에 맞춘다
    best = [-1] * len(ids)
    units = split_input(len(ids))
    for k in range(0, len(units), batch_size):
        part = units[k:k + batch_size]
        rows = [[tok.cls_token_id] + ids[a:b] + [tok.sep_token_id] for a, b in part]
        width = max(len(r) for r in rows)
        x = torch.tensor([r + [tok.pad_token_id or 0] * (width - len(r)) for r in rows], device=dev)
        att = torch.tensor([[1] * len(r) + [0] * (width - len(r)) for r in rows], device=dev)
        p = model(input_ids=x, attention_mask=att).logits.softmax(-1).cpu()
        for (a, b), pp in zip(part, p):
            n = b - a + 2
            for j in range(1, n - 1):
                g, dist = a + j - 1, min(j, n - 1 - j)
                if dist > best[g]:
                    best[g], probs[g] = dist, pp[j]
    return offs, probs


def decode(offs, probs, labels, thresholds=None):
    """3.2.7 decode: 1 - P(O)가 유형별 임계값 이상인 토큰에 가장 확률이 높은 유형을 붙인다.
    I가 B 없이 시작하면 새 구간으로 본다. 신뢰도 = 구간 토큰들의 1 - P(O) 중 최솟값.
    반환: [(start, end, 유형 코드, 신뢰도)]"""
    thresholds = thresholds or {}
    spans, cur = [], None
    for (s, e), q in zip(offs, probs):
        if s == e:
            continue
        nono = 1.0 - q[0].item()
        pre, t = labels[1 + int(q[1:].argmax())].split("-", 1)
        if nono < thresholds.get(t, DEFAULT_THRESHOLD):
            cur = None
            continue
        if pre == "B" or cur is None or cur[2] != t:
            cur = [s, e, t, nono]
            spans.append(cur)
        else:
            cur[1], cur[3] = e, min(cur[3], nono)
    return [(s, e, t, round(c, 4)) for s, e, t, c in spans]


def _check():
    assert len(LABELS) == 21
    assert split_input(10) == [(0, 10)]
    u = split_input(1200)
    assert u[0] == (0, 510) and u[1][0] == 382 and u[-1][1] == 1200
    assert all(b - a <= MAXLEN - 2 for a, b in u)
    # decode: O / B-NAME / I-NAME / I-ADDRESS(B 없이 시작 -> 새 구간) / 임계값 미만 토큰
    L = LABELS
    def row(o, lab, p):
        v = torch.zeros(len(L)); v[0] = o; v[L.index(lab)] = p; return v
    offs = [(0, 2), (3, 5), (5, 6), (7, 9), (10, 12)]
    probs = torch.stack([row(0.9, "B-NAME", 0.1), row(0.1, "B-NAME", 0.9), row(0.2, "I-NAME", 0.8),
                         row(0.3, "I-ADDRESS", 0.7), row(0.6, "B-ADDRESS", 0.4)])
    got = decode(offs, probs, L)
    assert got == [(3, 6, "NAME", 0.8), (7, 9, "ADDRESS", 0.7)], got
    # 유형별 임계값: 주소 임계값을 0.3으로 낮추면 마지막 토큰(1 - P(O) = 0.4)도 잡힌다
    got = decode(offs, probs, L, {"ADDRESS": 0.3})
    assert got[-1] == (10, 12, "ADDRESS", 0.4), got


if __name__ == "__main__":
    _check()
    print("model_infer 검사 통과")
