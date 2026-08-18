/**
 * `gitvault-live config` 대화형 질문 로직 — 순수 함수만 담는다(I/O 없음, stdin/stdout 모름).
 * `cli.ts` 가 readline 결과를 여기 함수들에 넣어 기본값 처리·검증·변경 요약을 위임한다.
 * 이렇게 분리해야 실제 stdin·서비스 없이 헤드리스로 테스트된다.
 *
 * 규칙:
 * - **Enter(빈 입력)는 모든 값 질문에서 현재값을 그대로 유지**한다(확인 질문 `parseConfirm` 은 예외 — 아래 참고).
 * - y/n 입력 지원 형태(대소문자 무시): 참 = `y`/`yes`/`예`/`네`/`ㅇ`, 거짓 = `n`/`no`/`아니오`/`아니요`/`ㄴ`.
 * - "적용할까요?" 확인은 `parseConfirm` 을 쓴다 — 되돌릴 수 없는(서비스 재시작) 동작이라 Enter 로 얼렁뚱땅
 *   넘어가면 안 되므로, 빈 입력도 무효 처리하고 다시 묻는다(값 질문과 의도적으로 다른 규칙).
 */
import { AI_BACKENDS, CUSTOM_BACKEND_ID, findBackend } from '../../shared/ai/backends';
import type { VaultSettings } from '../../shared/install/env';
import { DEBOUNCE_DEFAULT, DEBOUNCE_MIN } from './config';

export interface ConfigCurrent {
  aiEnabled: boolean;
  aiBackend: string;
  aiModel: string;
  aiCommand: string;
  debounceMs: number;
  remote: string;
  deviceId: string;
}

export type ConfigAnswers = ConfigCurrent;

export interface ParseResult<T> {
  ok: boolean;
  value?: T;
  error?: string;
}

const YES_WORDS = ['y', 'yes', '예', '네', 'ㅇ'];
const NO_WORDS = ['n', 'no', '아니오', '아니요', 'ㄴ'];

function isTruthyEnv(raw: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((raw ?? '').trim().toLowerCase());
}

/**
 * "현재 설정" 도출 — daemon 이 실제로 도는 env 를 최우선으로 삼고, env 에 값이 없는 항목만
 * vault 의 data.json(VaultSettings) 으로 보충한다. 둘 다 없으면 daemon 기본값(디바운스) 이거나 빈 값.
 *
 * env 는 문자열 map 이라 "키 자체가 없음"과 "빈 문자열"을 구분해야 하는 항목(AI_COMMIT 의 on/off)은
 * `in` 으로 존재 여부를 먼저 본다 — 그래야 "daemon 에 아직 AI_COMMIT 이 전혀 없어서 data.json 값을
 * 봐야 하는 경우"와 "daemon 이 명시적으로 꺼놨다(env.AI_COMMIT='0' 등 거짓값)"를 구분할 수 있다.
 */
export function deriveCurrent(env: Record<string, string>, settings: VaultSettings): ConfigCurrent {
  const aiEnabled = 'AI_COMMIT' in env ? isTruthyEnv(env.AI_COMMIT) : !!settings.aiCommitEnabled;
  const aiBackend = (env.AI_BACKEND ?? settings.aiBackend ?? '').trim();
  const aiModel = (env.AI_MODEL ?? settings.aiModel ?? '').trim();
  const aiCommand = (env.AI_COMMAND ?? settings.aiCustomCommand ?? '').trim();
  const debounceRaw = env.DEBOUNCE_MS;
  const debounceMs =
    debounceRaw !== undefined && /^\d+$/.test(debounceRaw) ? Number(debounceRaw) : DEBOUNCE_DEFAULT;
  const remote = (env.REMOTE ?? settings.repoUrl ?? '').trim();
  const deviceId = (env.DEVICE_ID ?? settings.deviceId ?? '').trim();
  return { aiEnabled, aiBackend, aiModel, aiCommand, debounceMs, remote, deviceId };
}

/** 값 질문용 y/n. 빈 입력 → 현재값 유지. */
export function parseYesNo(input: string, current: boolean): ParseResult<boolean> {
  const t = input.trim().toLowerCase();
  if (t === '') return { ok: true, value: current };
  if (YES_WORDS.includes(t)) return { ok: true, value: true };
  if (NO_WORDS.includes(t)) return { ok: true, value: false };
  return { ok: false, error: `y/n 으로 답해주세요 (${YES_WORDS.join('/')} 또는 ${NO_WORDS.join('/')})` };
}

/** 확인 질문용 y/n. 값 질문과 달리 빈 입력은 무효 — "그냥 Enter"로 서비스 재시작이 되면 안 된다. */
export function parseConfirm(input: string): ParseResult<boolean> {
  const t = input.trim().toLowerCase();
  if (YES_WORDS.includes(t)) return { ok: true, value: true };
  if (NO_WORDS.includes(t)) return { ok: true, value: false };
  return { ok: false, error: `y/n 으로 답해주세요 (${YES_WORDS.join('/')} 또는 ${NO_WORDS.join('/')})` };
}

/** 자유 텍스트(원격 URL·모델명·직접입력 명령 등). 빈 입력 → 현재값 유지, 그 외는 trim 해서 채택. */
export function parseFreeText(input: string, current: string): ParseResult<string> {
  if (input === '') return { ok: true, value: current };
  return { ok: true, value: input.trim() };
}

/** AI 백엔드 선택. 빈 입력 → 현재값 유지. 입력값은 알려진 backend id(대소문자 무시) 여야 한다. */
export function parseBackendChoice(input: string, current: string, knownIds: string[]): ParseResult<string> {
  const t = input.trim();
  if (t === '') return { ok: true, value: current };
  const lower = t.toLowerCase();
  const match = knownIds.find((id) => id.toLowerCase() === lower);
  if (!match) return { ok: false, error: `알 수 없는 AI 도구: ${t} (사용 가능: ${knownIds.join(', ')})` };
  return { ok: true, value: match };
}

/** 디바운스(ms). 빈 입력 → 현재값 유지. 양의 정수(daemon 최소치 DEBOUNCE_MIN 이상)만 허용. */
export function parseDebounceMs(input: string, current: number): ParseResult<number> {
  const t = input.trim();
  if (t === '') return { ok: true, value: current };
  if (!/^\d+$/.test(t)) return { ok: false, error: '숫자(ms)로 입력해주세요' };
  const n = Number(t);
  if (n < DEBOUNCE_MIN) return { ok: false, error: `${DEBOUNCE_MIN} 이상이어야 합니다` };
  return { ok: true, value: n };
}

/** 기기 식별자. 기존 값이 없을 때만 묻는다(cli.ts 가 판단) — 여기선 trim 만 하고 빈 입력도 그대로 허용
 *  (빈 채로 두면 daemon 이 최초 커밋 시 자동 생성해 `.git` 에 영속화한다). */
export function parseDeviceId(input: string): ParseResult<string> {
  return { ok: true, value: input.trim() };
}

export interface ChangeEntry {
  envKey: string;
  from: string;
  to: string;
}

function displayBool(b: boolean): string {
  return b ? '예' : '아니오';
}

function displayText(s: string): string {
  return s || '(없음)';
}

/**
 * 실제로 바뀐 항목만 나열한다 — 확인 전 요약, 그리고 "아무것도 안 바뀌면 재시작하지 않는다"의 판단
 * 기준이기도 하다(길이 0 = 변경 없음). AI 가 꺼진 채로 유지되면 backend/model/command 차이는 어차피
 * daemon 이 안 쓰므로 요약에서 제외한다(꺼진 채 백엔드만 바뀐 걸 "변경"으로 보여주면 혼란만 준다).
 */
export function summarizeChanges(current: ConfigCurrent, answers: ConfigAnswers): ChangeEntry[] {
  const out: ChangeEntry[] = [];
  if (current.aiEnabled !== answers.aiEnabled) {
    out.push({ envKey: 'AI_COMMIT', from: displayBool(current.aiEnabled), to: displayBool(answers.aiEnabled) });
  }
  if (answers.aiEnabled) {
    if (current.aiBackend !== answers.aiBackend) {
      out.push({ envKey: 'AI_BACKEND', from: displayText(current.aiBackend), to: displayText(answers.aiBackend) });
    }
    if (current.aiModel !== answers.aiModel) {
      out.push({ envKey: 'AI_MODEL', from: displayText(current.aiModel), to: displayText(answers.aiModel) });
    }
    if (current.aiCommand !== answers.aiCommand) {
      out.push({ envKey: 'AI_COMMAND', from: displayText(current.aiCommand), to: displayText(answers.aiCommand) });
    }
  }
  if (current.debounceMs !== answers.debounceMs) {
    out.push({ envKey: 'DEBOUNCE_MS', from: String(current.debounceMs), to: String(answers.debounceMs) });
  }
  if (current.remote !== answers.remote) {
    out.push({ envKey: 'REMOTE', from: displayText(current.remote), to: displayText(answers.remote) });
  }
  if (current.deviceId !== answers.deviceId) {
    out.push({ envKey: 'DEVICE_ID', from: displayText(current.deviceId), to: displayText(answers.deviceId) });
  }
  return out;
}

/** 질문에 쓸 알려진 백엔드 id 전체(프리셋 + 직접입력 탈출구). */
export function knownBackendIds(): string[] {
  return [...AI_BACKENDS.map((b) => b.id), CUSTOM_BACKEND_ID];
}

/** 이 백엔드가 모델명을 필요로 하는가(ollama). */
export function backendNeedsModel(id: string): boolean {
  return !!findBackend(id)?.needsModel;
}

export function isCustomBackend(id: string): boolean {
  return id === CUSTOM_BACKEND_ID;
}
