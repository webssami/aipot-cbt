/* =====================================================================
   Supabase 연결 설정
   ---------------------------------------------------------------------
   ★ 아래 두 줄만 본인 값으로 바꾸세요. (나머지는 건드리지 않아도 됩니다)
     - Supabase 화면의 [Connect] 버튼 또는 Settings > API Keys 에서 복사
     - SUPABASE_URL : https://○○○○.supabase.co
     - SUPABASE_KEY : sb_publishable_ 로 시작하는 "Publishable key"

   ⚠ secret 키(sb_secret_...) 와 service_role 키는 절대 여기에 넣지 마세요.
     이 파일은 학생 브라우저에 그대로 공개됩니다.
   ===================================================================== */
const SUPABASE_URL = 'https://wturyfjxcqiqatiaekaw.supabase.co';
const SUPABASE_KEY = 'sb_publishable_BWAY3JfAgLoyPS7XPozkUg_9_8Btn21';

/* ---------------------------------------------------------------------
   아래는 설정이 올바른지 검사하는 코드입니다. (수정하지 않아도 됩니다)
   --------------------------------------------------------------------- */
function checkConfig() {
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(SUPABASE_URL)) {
    return 'js/supabase.js 의 SUPABASE_URL 을 본인 프로젝트 주소(https://○○○.supabase.co)로 바꿔 주세요.';
  }
  if (SUPABASE_KEY.startsWith('sb_secret_')) {
    return '⚠ js/supabase.js 에 secret 키가 들어 있습니다. 바로 지우고 publishable 키(sb_publishable_...)로 바꾸세요. secret 키는 절대 공개하면 안 됩니다.';
  }
  if (SUPABASE_KEY.startsWith('sb_publishable_') && !SUPABASE_KEY.includes('여기에')) {
    return null; // 정상
  }
  if (SUPABASE_KEY.startsWith('eyJ')) {
    // 예전 방식(JWT) 키: anon 이면 허용, service_role 이면 차단
    try {
      const payload = SUPABASE_KEY.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      const role = JSON.parse(atob(payload)).role;
      if (role === 'service_role') {
        return '⚠ js/supabase.js 에 service_role 키가 들어 있습니다. 바로 지우고 publishable 키(sb_publishable_...)로 바꾸세요.';
      }
      if (role === 'anon') return null;
    } catch (e) { /* 아래 안내 문구로 이동 */ }
  }
  return 'js/supabase.js 의 SUPABASE_KEY 에 Publishable key(sb_publishable_...)를 붙여 넣어 주세요.';
}

const CBT_CONFIG_ERROR = checkConfig();

/* Supabase 연결 객체를 만드는 함수 (exam.js, admin.js 에서 사용)
   authOptions: 로그인 정보 저장 방식. 응시자 화면은 로그인이 필요 없어서 저장을 끕니다. */
function createDb(authOptions) {
  if (CBT_CONFIG_ERROR || !window.supabase) return null;   // 라이브러리를 못 받은 경우에도 오류로 멈추지 않게 함
  return window.supabase.createClient(SUPABASE_URL.replace(/\/$/, ''), SUPABASE_KEY, {
    auth: authOptions || {}
  });
}
