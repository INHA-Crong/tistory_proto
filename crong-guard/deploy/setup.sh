#!/usr/bin/env bash
# 서버 초기 설치 (Ubuntu 24.04). EC2에서 `sudo bash setup.sh`로 한 번 실행한다. 다시 실행해도 안전하다.
# 미리 올려 둘 것: /tmp/pii-guard-server.zip (프로젝트), /tmp/models/v4_s0 (모델 폴더)
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "sudo로 실행하세요"; exit 1; }
APP=/opt/pii-guard
HERE="$(cd "$(dirname "$0")" && pwd)"

echo "[1/7] 패키지"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q nginx python3-venv python3-pip unzip openssl curl

# 메모리 2GiB(t3.small)는 모델(약 1.5GB)을 올리면 빠듯하다. 스왑 2GB를 만들어 둔다 (이미 있으면 건너뜀)
if [ "$(swapon --show --noheadings | wc -l)" = 0 ] && [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "[2/7] 프로젝트와 모델"
id pgapp >/dev/null 2>&1 || useradd --system --home "$APP" --shell /usr/sbin/nologin pgapp
mkdir -p "$APP"
if [ -f /tmp/pii-guard-server.zip ]; then
  unzip -q -o /tmp/pii-guard-server.zip -d /tmp/pg-unpack
  cp -r /tmp/pg-unpack/pii-guard/mock-server "$APP/"
  mkdir -p "$APP/deploy" && cp -r /tmp/pg-unpack/pii-guard/deploy/. "$APP/deploy/"
  rm -rf /tmp/pg-unpack
fi
[ -d "$APP/mock-server" ] || { echo "프로젝트가 없습니다: /tmp/pii-guard-server.zip을 올리세요"; exit 1; }
if [ -d /tmp/models/v4_s0 ]; then
  mkdir -p "$APP/mock-server/model/models"
  rm -rf "$APP/mock-server/model/models/v4_s0"
  cp -r /tmp/models/v4_s0 "$APP/mock-server/model/models/"
fi
[ -f "$APP/mock-server/model/models/v4_s0/model.safetensors" ] || { echo "모델이 없습니다: /tmp/models/v4_s0을 올리세요"; exit 1; }

echo "[3/7] Python 환경 (torch는 CPU용을 쓴다)"
[ -d "$APP/venv" ] || python3 -m venv "$APP/venv"
"$APP/venv/bin/pip" install -q --upgrade pip
"$APP/venv/bin/pip" install -q torch==2.8.0 --index-url https://download.pytorch.org/whl/cpu
"$APP/venv/bin/pip" install -q fastapi uvicorn "transformers>=4.30"
chown -R pgapp:pgapp "$APP"

echo "[4/7] 설정 파일"
mkdir -p /etc/pii-guard
if [ ! -s /etc/pii-guard/origin-secret ]; then
  openssl rand -hex 24 > /etc/pii-guard/origin-secret
fi
chmod 600 /etc/pii-guard/origin-secret
SECRET="$(cat /etc/pii-guard/origin-secret)"
sed "s/__SECRET__/${SECRET}/" "$HERE/nginx-pii-guard.conf.template" > /etc/nginx/conf.d/pii-guard.conf
chmod 640 /etc/nginx/conf.d/pii-guard.conf
rm -f /etc/nginx/sites-enabled/default
[ -f /etc/pii-guard.env ] || cp "$HERE/pii-guard.env.template" /etc/pii-guard.env
cp "$HERE/pii-guard.service" /etc/systemd/system/pii-guard.service

echo "[5/7] 서비스 시작"
systemctl daemon-reload
systemctl enable pii-guard >/dev/null
systemctl restart pii-guard
nginx -t
systemctl enable nginx >/dev/null
systemctl reload nginx || systemctl restart nginx

echo "[6/7] 모델이 올라올 때까지 대기 (최대 2분)"
for i in $(seq 1 60); do
  if curl -fs -H "X-PG-Origin: ${SECRET}" http://127.0.0.1/health | grep -q '"model_loaded":true'; then OK=1; break; fi
  sleep 2
done
[ "${OK:-0}" = 1 ] || { echo "모델이 올라오지 않았습니다. 로그: journalctl -u pii-guard -n 50"; exit 1; }

echo "[7/7] 완료"
echo "비밀 값은 화면에 출력하지 않았습니다. 아래 명령으로 직접 확인해 API Gateway 통합의 헤더 X-PG-Origin 에 붙여 넣으세요 (채팅이나 저장소에 올리지 마세요):"
echo "  sudo cat /etc/pii-guard/origin-secret"
