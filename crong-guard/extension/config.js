// 확장 프로그램 설정. 서비스 워커와 사이드 패널이 import 한다.
// 서버 주소(API Gateway). 주소를 바꾸면 manifest.json의 host_permissions도 같이 바꾼다.
export const CONFIG = {
  API_BASE: 'https://fdghf2snhd.execute-api.ap-northeast-2.amazonaws.com',
  ANALYZE_PATH: '/analyze',
  MAX_BODY_CHARS: 10000, // 설계서 FR-02 (변동 가능)
  SERVER_TIMEOUT_MS: 5000, // 설계서 FR-02 (변동 가능)
  RENDER_TIMEOUT_MS: 10000, // 변환 1건당 제한 (설계서 3.3.5)
  RENDER_SCALE: 2, // 렌더링 배율. 관리자 한 곳에서만 정한다 (설계서 3.1.4)
};
