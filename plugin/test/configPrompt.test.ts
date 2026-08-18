/**
 * `gitvault-live config` 대화형 질문의 순수 로직(daemon/src/prompt.ts) 검증 — I/O 없이 헤드리스로 돈다.
 * 실행: npm run test:configprompt -w plugin
 */
import {
  ConfigAnswers,
  ConfigCurrent,
  backendNeedsModel,
  deriveCurrent,
  isCustomBackend,
  knownBackendIds,
  parseBackendChoice,
  parseConfirm,
  parseDebounceMs,
  parseDeviceId,
  parseFreeText,
  parseYesNo,
  summarizeChanges,
} from '../../daemon/src/prompt';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok: ${msg}`);
}

function main(): void {
  // ── deriveCurrent: env 우선, data.json 은 폴백 ──
  {
    const env = { VAULT_PATH: '/v', DEVICE_ID: 'dev-env', DEBOUNCE_MS: '7000' };
    const settings = { deviceId: 'dev-json', repoUrl: 'https://example.com/r.git', aiCommitEnabled: true, aiBackend: 'claude' };
    const c = deriveCurrent(env, settings);
    assert(c.deviceId === 'dev-env', 'DEVICE_ID 는 env 값이 우선한다');
    assert(c.debounceMs === 7000, 'DEBOUNCE_MS 는 env 값을 그대로 쓴다');
    assert(c.remote === 'https://example.com/r.git', 'REMOTE 가 env 에 없으면 data.json repoUrl 로 폴백');
  }
  {
    // AI_COMMIT 키가 env 에 아예 없으면 data.json 값을 그대로 쓴다(꺼짐이 아니라 true).
    const env = { VAULT_PATH: '/v' };
    const settings = { aiCommitEnabled: true, aiBackend: 'gemini' };
    const c = deriveCurrent(env, settings);
    assert(c.aiEnabled === true, 'AI_COMMIT 키가 env 에 없으면 data.json aiCommitEnabled 로 폴백');
    assert(c.aiBackend === 'gemini', 'AI_BACKEND 도 data.json 폴백');
  }
  {
    // env 에 AI_COMMIT 키가 명시적으로 있으면(꺼짐이라도) data.json 을 보지 않는다 — "실제로 도는 값"이 진실.
    const env = { VAULT_PATH: '/v', AI_COMMIT: '0' };
    const settings = { aiCommitEnabled: true, aiBackend: 'claude' };
    const c = deriveCurrent(env, settings);
    assert(c.aiEnabled === false, 'env 가 명시적으로 꺼놨으면 data.json 이 켜져 있어도 꺼짐이 이긴다');
  }
  {
    const empty = deriveCurrent({}, {});
    assert(empty.debounceMs === 3000, 'env·data.json 둘 다 없으면 daemon 기본 디바운스(3000)');
    assert(empty.deviceId === '' && empty.remote === '' && empty.aiBackend === '', '나머지는 빈 값');
  }

  // ── parseYesNo: Enter → 현재값 유지, 한/영 다양한 표기 지원 ──
  {
    assert(parseYesNo('', true).value === true, 'y/n: 빈 입력은 현재값(true) 유지');
    assert(parseYesNo('', false).value === false, 'y/n: 빈 입력은 현재값(false) 유지');
    for (const w of ['y', 'Y', 'yes', 'YES', '예', '네', 'ㅇ']) {
      assert(parseYesNo(w, false).value === true, `y/n: "${w}" → true`);
    }
    for (const w of ['n', 'N', 'no', '아니오', '아니요', 'ㄴ']) {
      assert(parseYesNo(w, true).value === false, `y/n: "${w}" → false`);
    }
    const bad = parseYesNo('글쎄요', true);
    assert(!bad.ok && !!bad.error, 'y/n: 알 수 없는 입력은 무효(재질문 대상)');
  }

  // ── parseConfirm: 값 질문과 달리 빈 입력이 무효(재확인) ──
  {
    const blank = parseConfirm('');
    assert(!blank.ok, 'confirm: 빈 입력(Enter) 은 무효 — 재시작처럼 되돌릴 수 없는 동작을 Enter 로 넘기지 않는다');
    assert(parseConfirm('y').value === true, 'confirm: y → true');
    assert(parseConfirm('아니오').value === false, 'confirm: 아니오 → false');
    assert(!parseConfirm('ㅁㄴㅇㄹ').ok, 'confirm: 무관한 입력은 무효');
  }

  // ── parseFreeText: Enter → 현재값 유지, 그 외는 trim ──
  {
    assert(parseFreeText('', '기존값').value === '기존값', 'text: 빈 입력은 현재값 유지');
    assert(parseFreeText('  새 값  ', '기존값').value === '새 값', 'text: 새 입력은 trim 되어 채택');
  }

  // ── parseBackendChoice: Enter → 현재값 유지, 알려진 id 만 허용 ──
  {
    const known = knownBackendIds();
    assert(known.includes('claude') && known.includes('custom'), 'knownBackendIds: 프리셋 + custom 포함');
    assert(parseBackendChoice('', 'claude', known).value === 'claude', 'backend: 빈 입력은 현재값 유지');
    assert(parseBackendChoice('GEMINI', 'claude', known).value === 'gemini', 'backend: 대소문자 무시하고 정규 id 로 매칭');
    const bad = parseBackendChoice('no-such-tool', 'claude', known);
    assert(!bad.ok && !!bad.error, 'backend: 모르는 id 는 무효(재질문 대상)');
  }

  // ── parseDebounceMs: Enter → 현재값, 숫자·최소치 검증 ──
  {
    assert(parseDebounceMs('', 3000).value === 3000, 'debounce: 빈 입력은 현재값 유지');
    assert(parseDebounceMs('5000', 3000).value === 5000, 'debounce: 정상 숫자 채택');
    assert(!parseDebounceMs('abc', 3000).ok, 'debounce: 숫자가 아니면 무효');
    assert(!parseDebounceMs('10', 3000).ok, 'debounce: 최소치(100) 미만은 무효');
    assert(parseDebounceMs('100', 3000).value === 100, 'debounce: 최소치는 허용');
  }

  // ── parseDeviceId: 항상 trim, 빈 값도 허용(자동생성 위임) ──
  {
    assert(parseDeviceId('  srv-1  ').value === 'srv-1', 'deviceId: trim 적용');
    assert(parseDeviceId('').value === '', 'deviceId: 빈 입력도 유효(자동생성)');
  }

  // ── backendNeedsModel / isCustomBackend ──
  {
    assert(backendNeedsModel('ollama') === true, 'ollama 는 모델명이 필요하다');
    assert(backendNeedsModel('claude') === false, 'claude 는 모델명이 필요 없다');
    assert(isCustomBackend('custom') === true, 'custom 은 직접입력 백엔드');
    assert(isCustomBackend('claude') === false, 'claude 는 직접입력이 아니다');
  }

  // ── summarizeChanges: 바뀐 항목만, 하나도 안 바뀌면 빈 배열 ──
  {
    const current: ConfigCurrent = {
      aiEnabled: true,
      aiBackend: 'claude',
      aiModel: '',
      aiCommand: '',
      debounceMs: 3000,
      remote: 'https://example.com/r.git',
      deviceId: 'dev-1',
    };
    const same: ConfigAnswers = { ...current };
    assert(summarizeChanges(current, same).length === 0, '변경 없음 → 빈 배열');

    const changedDebounce: ConfigAnswers = { ...current, debounceMs: 5000 };
    const diffs = summarizeChanges(current, changedDebounce);
    assert(diffs.length === 1, '디바운스만 바뀌면 항목 1개');
    assert(diffs[0].envKey === 'DEBOUNCE_MS' && diffs[0].from === '3000' && diffs[0].to === '5000', 'DEBOUNCE_MS 변경 요약 내용');

    // AI 가 꺼진 채로 유지되면 backend/model/command 차이는 무시(daemon 이 어차피 안 씀).
    const offCurrent: ConfigCurrent = { ...current, aiEnabled: false, aiBackend: 'claude' };
    const offAnswers: ConfigAnswers = { ...offCurrent, aiBackend: 'gemini' };
    assert(summarizeChanges(offCurrent, offAnswers).length === 0, 'AI 꺼진 채 백엔드만 바뀌면 요약에서 제외');

    // 여러 항목이 동시에 바뀌면 전부 나열.
    const many: ConfigAnswers = {
      ...current,
      debounceMs: 4000,
      remote: 'https://example.com/other.git',
      deviceId: 'dev-2',
    };
    const manyDiffs = summarizeChanges(current, many);
    assert(manyDiffs.length === 3, '여러 항목이 바뀌면 전부 나열');
    assert(manyDiffs.some((d) => d.envKey === 'REMOTE'), 'REMOTE 변경 포함');
    assert(manyDiffs.some((d) => d.envKey === 'DEVICE_ID'), 'DEVICE_ID 변경 포함');
  }

  console.log('CONFIG PROMPT OK');
}

main();
