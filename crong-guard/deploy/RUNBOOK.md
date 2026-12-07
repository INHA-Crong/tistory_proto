# 클라우드 설정 순서 (학교 공유 계정 규칙 반영)

구조: 확장 프로그램 --HTTPS--> **API Gateway(HTTP API)** `xxxx.execute-api.ap-northeast-2.amazonaws.com` --HTTP 80--> EC2(nginx → uvicorn + 모델)

- 학교 규칙: Route 53, ACM, 도메인 사용 금지. 허용 서비스는 EC2, Lambda, RDS, DynamoDB, S3, API Gateway, Amplify, SQS, SNS. **CloudFront는 케이스별 검토(승인 필요)**. Access Key 발급 불가, 서울(ap-northeast-2), EC2는 t3.nano ~ t3.medium만 (이 계정에서는 t3.small로 생성됨).
- 그래서 기본은 **API Gateway**(허용 목록에 있음). CloudFront 승인을 받았다면 3절 끝의 "CloudFront로 할 때"를 따른다.
- RDS는 쓰지 않는다 (서버는 글 본문을 저장하지 않는다).
- **API Gateway와 EC2 사이는 HTTP(평문)다.** 사용자 ↔ API Gateway 구간만 HTTPS다. 이 한계는 계획서와 발표에서 밝힌다.
- EC2의 80번은 API Gateway 주소 범위만 골라 열 수 없어 **전체 공개**가 된다. 대신 (1) API Gateway가 붙이는 비밀 헤더가 없으면 nginx가 403, (2) nginx의 IP별 요청 제한, (3) API Gateway 스테이지 호출 제한으로 막는다. CloudFront보다 접근 제한이 약하다.
- 예산은 팀 전체가 같이 쓴다. 쓰지 않을 때는 인스턴스를 **중지**한다.

## 0. 계정 (콘솔)
1. MFA 등록 → **로그아웃 후 MFA로 다시 로그인** (안 하면 권한 거부가 계속된다)
2. 리전: **서울 (ap-northeast-2)**. 오른쪽 위에서 확인. 인스턴스·VPC가 안 보이면 거의 리전 문제다.
3. VPC 화면에서 **기본 VPC**가 보이는지 확인. 없으면 작업 → 기본 VPC 생성 (막히면 학교 관리자 문의). 새 VPC는 만들지 않는다.

## 1. 서버 만들기 (콘솔)
**보안 그룹은 보안 그룹 화면에서 따로 만들지 않는다.** 이 계정은 정책 `ControlOnlyOwnResources`가 "본인이 만든 것"이 아닌 리소스의 규칙 추가·삭제를 명시적으로 막는다. 보안 그룹 화면에서 직접 만든 그룹은 규칙을 넣지도, 지우지도 못했다(`AuthorizeSecurityGroupIngress`, `DeleteSecurityGroup` 거부). 학교 안내대로 **인스턴스 시작 화면에서 보안 그룹을 새로 만들고, 허용 규칙은 모두 해제**한 뒤, 인스턴스가 생긴 다음 그 그룹의 인바운드 규칙을 고친다.
인스턴스 유형은 t3.medium이 `RunInstances` 권한 거부로 막힌 적이 있고, **t3.small로는 생성됐다**.

**① 인스턴스 시작** (EC2 → 인스턴스 시작)
- 이름 `pii-guard-server`, AMI **Ubuntu Server 24.04 LTS** (x86_64)
- 유형 **t3.small** (2 vCPU, 2GiB). 학교 허용 최대는 t3.medium(4GiB)이라 권한이 열리면 중지 → 인스턴스 유형 변경으로 올린다.
  메모리가 빠듯해서 `setup.sh`가 스왑 2GB를 만든다. 서버 설치 뒤 `free -m`으로 확인한다.
- 키 페어: 새로 만들어 `.pem`을 안전하게 보관 (분실하면 접속 불가, 채팅에 올리지 않는다)
- 네트워크 설정 → 편집: **기본 VPC**, 기본 서브넷(퍼블릭), 퍼블릭 IP 자동 할당 **활성화**, 보안 그룹 **새로 생성**하고 **SSH·HTTP·HTTPS 허용 체크는 모두 해제**
- 스토리지: gp3 **30GiB**
- 인스턴스는 한 개 (Multi-AZ, 로드 밸런서, 프라이빗 서브넷 사용 안 함)

**② 만든 뒤 반드시 할 일**
1. 인스턴스 선택 → 작업 → 보안 → **IAM 역할 수정** → `SafeInstanceProfileForUser-<내 사용자 이름>` 연결 (이 학교 계정은 `inha-capstone-07`). 학교 규칙상 필수.
2. 인스턴스의 보안 그룹(인스턴스 → 보안 탭 → 보안 그룹 링크) → 인바운드 규칙 편집
   | 유형 | 포트 | 소스 |
   |---|---|---|
   | SSH | 22 | **내 IP** |
   | HTTP | 80 | 0.0.0.0/0 (API Gateway용. 비밀 헤더로 막는다, 위 안내 참고) |
   - CloudFront를 쓰는 경우(승인 필요)는 80번 소스를 접두사 목록 `com.amazonaws.global.cloudfront.origin-facing`으로 한다.
   - 아웃바운드는 기본값(전체 허용) 그대로 (패키지와 torch 설치에 필요).
   - 80번 규칙은 서버 설치(2절)를 마치고 3절을 할 때 추가해도 된다.
3. **탄력적 IP**: EC2 → 탄력적 IP → 할당 → 인스턴스에 연결 (권한이 막혀 있으면 학교에 문의).
   - 탄력적 IP가 없으면 인스턴스를 중지/시작할 때마다 퍼블릭 IP와 DNS가 바뀐다. 그때마다 3절의 통합 URL을 새 DNS로 고쳐야 한다.
   - 인스턴스를 중지해도 탄력적 IP·EBS 요금은 계속 나간다 (마지막 절).
4. 인스턴스 상세의 **퍼블릭 IPv4 DNS**(`ec2-…ap-northeast-2.compute.amazonaws.com`)를 적어 둔다.

## 2. 서버 설치 (내 컴퓨터 터미널)
서버용 압축 파일(`pii-guard-server.zip`: 서버 코드와 설치 파일만 들어 있음, 확장 프로그램은 올리지 않는다)과 모델 폴더(`model_server_v4.zip`을 푼 뒤의 `models/v4_s0`)를 준비한다.
```bash
# 내 컴퓨터에서 (경로는 내 환경에 맞게). <키>.pem 권한: chmod 400
scp -i <키>.pem pii-guard-server.zip ubuntu@<퍼블릭 IP>:/tmp/
scp -i <키>.pem -r models ubuntu@<퍼블릭 IP>:/tmp/       # models/v4_s0 가 들어 있는 폴더
ssh -i <키>.pem ubuntu@<퍼블릭 IP>
```
서버에서:
```bash
cd /tmp && unzip -q -o pii-guard-server.zip -d /tmp/pg-src
sudo bash /tmp/pg-src/pii-guard/deploy/setup.sh      # 몇 분 걸린다 (torch 설치)
sudo bash /tmp/pg-src/pii-guard/deploy/check.sh      # 모두 통과해야 한다
```
- `setup.sh` 마지막에 **비밀 헤더** 이름(`X-PG-Origin`)과 값이 출력된다. 3절에서 쓴다. (`/etc/pii-guard/origin-secret`에도 있다.) 채팅이나 저장소에 올리지 않는다.
- 문제가 생기면: `journalctl -u pii-guard -n 50`, `sudo nginx -t`, `df -h`, `free -m`
- t3는 CPU 크레딧을 쓰는 유형이라 연속 요청에서 느려질 수 있다 (5절에서 측정).

## 3. API Gateway 만들기 (콘솔)
API Gateway → **API 생성 → HTTP API → 빌드**
1. **통합 추가**: HTTP, 메서드 `ANY`, URL 엔드포인트 `http://<퍼블릭 IPv4 DNS>/{proxy}`
2. API 이름 `pii-guard`
3. **경로**: `ANY /{proxy+}` → 위 통합에 연결
4. 스테이지: `$default` (자동 배포)
5. 만든 뒤 해당 **통합 → 관리 → 파라미터 매핑**에 요청 매핑 두 개 추가 (유형: 헤더, 작업: **덮어쓰기**)
   | 헤더 이름 | 값 |
   |---|---|
   | `X-PG-Origin` | 2절에서 출력된 비밀 값 |
   | `X-PG-Client-IP` | `$context.identity.sourceIp` |
6. **CORS는 설정하지 않는다** (서버가 직접 처리한다: `PG_ALLOWED_ORIGIN`).
7. **스테이지 → 제한(throttling)**: 속도 10, 버스트 20 정도로 낮춘다 (남이 이 주소를 알아냈을 때의 상한).
8. **액세스 로그는 켜지 않는다** (본문 비저장 규칙).
9. 통합의 제한 시간은 기본(30초) 그대로 둔다 (nginx 25초).
10. 기본 호출 주소 `https://xxxx.execute-api.ap-northeast-2.amazonaws.com` 를 적어 둔다.

**확인** (내 컴퓨터):
```bash
curl -i https://xxxx.execute-api.ap-northeast-2.amazonaws.com/health   # 200, {"ok":true,"analyzer":"pipeline","model_loaded":true}
curl -i http://<퍼블릭 IP>/health                                       # 403 (비밀 헤더가 없으므로)
curl -i https://xxxx.execute-api.ap-northeast-2.amazonaws.com/demo     # 404
```
- 403이면 헤더 이름·값 또는 파라미터 매핑이 틀린 것. 500·503·504면 API Gateway가 EC2에 닿지 못하는 것 (보안 그룹 80번, nginx 상태, 통합 URL의 DNS가 바뀌지 않았는지).
- 통합 URL에 `/{proxy}`를 넣는 방식과 파라미터 매핑 입력 방법은 콘솔 화면이 바뀔 수 있다.

### CloudFront로 할 때 (승인을 받은 경우만)
- 보안 그룹의 80번 소스를 **접두사 목록** `com.amazonaws.global.cloudfront.origin-facing`으로 한다 (규칙 한도 60개 중 55개를 쓰므로 다른 규칙과 분리된 그룹을 쓴다).
- CloudFront → 배포 생성: 원본 도메인 = 퍼블릭 IPv4 DNS, 프로토콜 HTTP만(80), 원본 사용자 지정 헤더 `X-PG-Origin` = 비밀 값, 뷰어 프로토콜 HTTPS만, 허용 메서드 **GET, HEAD, OPTIONS, PUT, POST, PATCH, DELETE**, 캐시 정책 **CachingDisabled**, 원본 요청 정책 **AllViewerExceptHostHeader**, 표준 로깅 끔, WAF 사용 안 함.
- 사용자 IP는 `X-Forwarded-For` 맨 끝 값으로 nginx가 읽는다 (`X-PG-Client-IP` 헤더는 없어도 된다).

## 4. 확장 프로그램 연결
확장의 `extension/config.js` `API_BASE`와 `extension/manifest.json` `host_permissions`를 `https://xxxx.execute-api.ap-northeast-2.amazonaws.com` 주소로 바꾼다. 확장 ID는 manifest의 `key`로 고정되어 있고, 배포용 manifest에는 데모용 권한이 없다.
서버의 `PG_ALLOWED_ORIGIN=chrome-extension://<확장 ID>` 는 `sudo nano /etc/pii-guard.env` 로 채우고 `sudo systemctl restart pii-guard`.

## 5. 성능 측정 (서버)
목표: 2,000자 ≤ 1초, 10,000자 ≤ 4초 (서버 처리 시간은 `journalctl -u pii-guard` 에 글자 수와 시간만 남는다), 버튼에서 결과 표시까지 ≤ 3초 (API Gateway 경유).
- 개발 환경(2코어)에서 잰 값은 2,000자 약 0.9초, 10,000자 약 3.8초다. t3.medium에서는 다를 수 있으니 **직접 재고**, 연속으로 여러 번 보내 느려지는지도 본다.
- 모자라면 학교가 허용하는 범위(t3.medium까지)에서는 더 올릴 수 없다. 그때는 입력 길이 제한이나 모델 쪽 조정을 팀과 의논하고, 학교에 유형 상향을 문의한다.

## 6. 끝난 뒤 정리 (비용이 계속 나가는 것)
- 평소 안 쓸 때: 인스턴스 **중지**만 해도 EC2 시간 요금은 멈춘다 (EBS, 탄력적 IP 요금은 남음).
- 사용 기간(2026-11-03 ~ 12-15) 뒤: API Gateway(또는 CloudFront 배포) 삭제, EC2 종료, **탄력적 IP 해제**, EBS 볼륨이 같이 삭제됐는지 확인.
- 비용 예상: 12월 15일까지 상시 가동 시 약 37달러 (EC2 약 30, EBS 약 3, 퍼블릭 IPv4 약 4). 팀 예산을 같이 쓰므로 필요할 때만 켠다.
