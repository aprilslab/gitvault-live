/**
 * daemonStateForVault — CLI `status --json` 출력에서 "이 vault 하나"의 상태만 뽑는 순수 함수 검증.
 * 설정 화면의 daemon 섹션이 이 함수로 상태 행(실행 중/멈춤/모드/AI/이중설치 경고)을 계산한다.
 * 실행: npm run test:daemonstate -w plugin
 */
import { daemonStateForVault } from '../src/sync/DaemonInstall';

let fail = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) {
    fail++;
    console.log(`  FAIL: ${msg}`);
  } else {
    console.log(`  ok: ${msg}`);
  }
}

function instance(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    name: 'skills',
    vaultPath: '/Users/foo/.claude/skills',
    mode: 'user',
    servicePath: '/x',
    daemonJs: '/x/daemon.js',
    running: true,
    ai: '꺼짐',
    ...overrides,
  };
}

function main(): void {
  const vault = '/Users/foo/.claude/skills';

  // 미설치: 같은 이름의 인스턴스가 하나도 없음.
  {
    const json = JSON.stringify([]);
    const s = daemonStateForVault(json, vault);
    assert(s.kind === 'not-installed', '빈 목록 → not-installed');
  }
  {
    // 다른 vault 만 잡혀 있는 경우도 "이 vault" 기준으로는 미설치여야 한다 — 여러 vault 를 쓸 때
    // 다른 vault 의 daemon 을 자기 것으로 오판하지 않는 것이 이번 수정의 핵심.
    const json = JSON.stringify([instance({ name: 'sue', vaultPath: '/Users/foo/sue' })]);
    const s = daemonStateForVault(json, vault);
    assert(s.kind === 'not-installed', '다른 vault 인스턴스만 있으면 이 vault 는 not-installed');
  }

  // 설치 + 실행 중.
  {
    const json = JSON.stringify([instance({ running: true, mode: 'user', ai: 'claude' })]);
    const s = daemonStateForVault(json, vault);
    assert(s.kind === 'installed', '설치됨 → installed');
    if (s.kind === 'installed') {
      assert(s.running === true, '실행 중 → running=true');
      assert(s.mode === 'user', '모드 반영');
      assert(s.ai === 'claude', 'AI 백엔드 반영');
      assert(s.dualMode === false, '단일 인스턴스는 dualMode=false');
    }
  }

  // 설치 + 멈춤.
  {
    const json = JSON.stringify([instance({ running: false, mode: 'system', ai: '꺼짐' })]);
    const s = daemonStateForVault(json, vault);
    assert(s.kind === 'installed', '설치됨(멈춤) → installed');
    if (s.kind === 'installed') {
      assert(s.running === false, '멈춤 → running=false');
      assert(s.mode === 'system', '모드 반영(system)');
    }
  }

  // 같은 이름이 user·system 두 모드로 동시에 — 중복 커밋 위험 경고.
  {
    const json = JSON.stringify([
      instance({ mode: 'user', running: true }),
      instance({ mode: 'system', running: false }),
    ]);
    const s = daemonStateForVault(json, vault);
    assert(s.kind === 'installed', '이중 설치도 installed');
    if (s.kind === 'installed') {
      assert(s.dualMode === true, '같은 이름이 두 모드에 있으면 dualMode=true');
      // 실행 중인 쪽을 대표로 보여준다 — "동기화가 실제로 도는가" 가 사용자에게 중요한 정보.
      assert(s.running === true, '대표 인스턴스는 실행 중인 쪽');
      assert(s.mode === 'user', '대표 인스턴스의 모드도 실행 중인 쪽 기준');
    }
  }

  // 둘 다 멈춰 있으면 그중 하나를 대표로(크래시 없이).
  {
    const json = JSON.stringify([
      instance({ mode: 'user', running: false }),
      instance({ mode: 'system', running: false }),
    ]);
    const s = daemonStateForVault(json, vault);
    if (s.kind === 'installed') {
      assert(s.dualMode === true, '둘 다 멈춰도 dualMode 는 유지');
      assert(s.running === false, '둘 다 멈추면 대표도 멈춤');
    } else {
      assert(false, '둘 다 멈춰도 installed 로 판정돼야 함');
    }
  }

  // JSON 파싱 실패 → unknown (크래시 없이).
  {
    const s = daemonStateForVault('이것은 JSON 이 아닙니다', vault);
    assert(s.kind === 'unknown', '파싱 불가 문자열 → unknown');
  }
  {
    const s = daemonStateForVault('', vault);
    assert(s.kind === 'unknown', '빈 문자열 → unknown');
  }
  {
    // 배열이 아닌 유효한 JSON(예: CLI 가 사람이 읽는 표를 실수로 --json 없이 내보낸 경우 등)도
    // 크래시 없이 unknown 으로 처리돼야 한다.
    const s = daemonStateForVault(JSON.stringify({ oops: true }), vault);
    assert(s.kind === 'unknown', '배열이 아닌 JSON → unknown');
  }
  {
    // 배열 안 원소가 기대한 모양이 아니어도(name 없음 등) 크래시하지 않는다.
    const s = daemonStateForVault(JSON.stringify([{ foo: 'bar' }, null, 42]), vault);
    assert(s.kind === 'not-installed', '이상한 원소가 섞여도 크래시 없이 not-installed');
  }

  console.log(fail === 0 ? 'daemonState: 전부 통과' : `daemonState: ${fail}건 실패`);
  if (fail > 0) process.exit(1);
}

main();
