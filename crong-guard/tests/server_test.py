import sys
import os; sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'mock-server'))
from fastapi.testclient import TestClient
import server
c = TestClient(server.app)
text = "엄마는 김영희이고 부산시 해운대구 우동에 살아요. 연락처는 010-1234-5678 이에요!\n이메일 a@b.com 😀 홍길동"
r = c.post('/analyze', json={'text': text, 'platform': 'tistory'})
assert r.status_code == 200, r.status_code
j = r.json()
assert j['detections'], '탐지 결과가 비어 있음'
u = text.encode('utf-16-le')
for d in j['detections']:
    seg = u[d['start']*2:d['end']*2].decode('utf-16-le')
    assert seg == d['text'], f"위치가 UTF-16 기준이 아님: {d}"  # 이모지 뒤 항목에서 어긋나기 쉽다
    print(d['type'], d['text'], d['start'], d['end'], d['source'])
assert c.post('/analyze', json={'text': 'a'*10001, 'platform': 'x'}).status_code == 413
r = c.post('/analyze', json={'text': 123})
assert r.status_code == 422 and r.json() == {'error': 'bad_request'}, r.text  # 입력값을 되돌려 주지 않는다
assert c.get('/health').json()['ok'] is True
assert c.get('/demo').status_code == 200
print('ALL SERVER TESTS PASSED')
