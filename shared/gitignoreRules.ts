/**
 * vault repo 에 보장되는 필수 .gitignore 규칙 — plugin·daemon·templates 의 **단일 진실**.
 *
 * 과거엔 plugin/daemon/templates 세 곳에 목록이 각각 하드코딩돼 있었다(parity drift 원). 규칙을
 * 늘릴 때 한 곳만 고치면 데몬만 도는 vault 와 플러그인 vault 의 무시 범위가 갈린다 → 여기서만 고친다.
 * `templates/vault.gitignore` 와의 일치는 plugin/test/gitignoreRules.test.ts 가 검증한다.
 *
 * [원칙] "되살릴 수 있는 것"만 무시한다 — 도구가 재생성하는 캐시·빌드 산출물, 기기별 앱 설정,
 * 비밀. 사용자가 손으로 쓴 노트는 절대 이 목록에 들어가지 않는다.
 */
export const VAULT_IGNORE_RULES: readonly string[] = [
  // Obsidian 설정 전체 — 기기별 상태(workspace.json)이고 union 병합이 불가능하며,
  // data.json 에는 기기별 deviceId·평문 토큰이 들어 팀원끼리 서로 덮어쓴다.
  '.obsidian/',

  // Python 캐시·가상환경 — 전부 재생성물. vault 에 스크립트를 같이 두는 사용자가 많다.
  '__pycache__/',
  '*.pyc',
  '*.pyo',
  '.venv/',
  'venv/',
  '.mypy_cache/',
  '.pytest_cache/',
  '.ruff_cache/',

  // Node 의존성 — 수천~수만 파일. 동기화되면 커밋·병합이 사실상 멈춘다.
  'node_modules/',

  // 비밀 — vault 는 팀 공유 repo 라 토큰·키가 원격에 남으면 회수 불가.
  '.env',
  '.env.*',

  // 에디터/IDE 설정 — 기기·개인 취향 상태.
  '.vscode/',
  '.idea/',
  '*.swp',

  // OS 잡동사니.
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
];
