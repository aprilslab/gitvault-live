/**
 * AI 커밋 문구 서비스 — 예열(캐시) · 조회 · 서킷브레이커.
 *
 * 왜 예열하나: AI CLI 는 부팅 오버헤드가 지배적이라 6~20초가 걸린다(실측: claude 6.1s, gemini 18.4s).
 * 저장은 사용자가 버튼을 누르고 기다리는 동작이라, 그 시점에 호출하면 매 저장이 그만큼 멈춘다.
 * 그래서 **타이핑이 멎은 뒤 백그라운드로 미리 만들어** 두고, 저장 때는 캐시를 쓴다.
 *
 * 캐시 키는 tree sha 가 아니라 **diff 해시**다. 저장 흐름은 mergeDown 으로 남의 저장분을 흡수한 뒤
 * tree 를 계산하므로, tree 를 키로 쓰면 내 변경이 그대로인데도 팀원이 저장한 것만으로 미스가 난다.
 *
 * 실패는 전부 조용한 폴백이며, 연속 실패가 쌓이면 세션 동안 스스로 물러난다(무의미한 재시도 방지).
 */
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'crypto';
import { enrichedGitPath } from '../gitEnv';
import { AI_BACKENDS, CUSTOM_BACKEND_ID, findBackend, findExecutable, parseCustomCommand } from './backends';
import { PROMPT, composeSubject, runAiCli, sanitizeSubject } from './commitMessage';

/** 백그라운드 생성 상한 — 매달린 프로세스 정리 기준. */
export const BACKGROUND_TIMEOUT_MS = 60_000;
/** 저장 시 캐시 미스면 이만큼만 기다리고 폴백한다. */
export const SAVE_WAIT_MS = 7_000;
/** 이 횟수만큼 연속 실패하면 세션 동안 물러난다. */
const FAILURE_LIMIT = 3;

export interface AiCommitConfig {
  enabled: boolean;
  backendId: string;
  /** ollama 등 모델명이 필요한 백엔드용. */
  model: string;
  /** 직접 입력 명령(backendId === 'custom'). */
  customCommand: string;
}

export interface AiInput {
  /** diff 해시 — 캐시 키. */
  key: string;
  /** AI 에 stdin 으로 넘길 본문. */
  text: string;
  /** 제목에 붙일 기계적 파일 수. */
  fileCount: number;
}

/** diff 본문 → 캐시 키. */
export function diffKey(diff: string): string {
  return createHash('sha1').update(diff).digest('hex');
}

export class CommitMessageService {
  private cache: { key: string; subject: string } | null = null;
  private inflight: { key: string; promise: Promise<string | null> } | null = null;
  private failures = 0;
  private disabledReason: string | null = null;
  private workDir: string | null = null;

  constructor(
    private readonly config: () => AiCommitConfig,
    private readonly log: (msg: string) => void = () => undefined,
  ) {}

  /** 설정 화면에 보여줄 마지막 실패 사유(세션 중단 상태면 그 이유). */
  get lastFailure(): string | null {
    return this.disabledReason;
  }

  /** 지금 AI 문구를 시도할 수 있는 상태인가. */
  get isActive(): boolean {
    return this.config().enabled && this.disabledReason === null && this.resolveCommand() !== null;
  }

  /** 설정이 바뀌면 중단 상태와 캐시를 푼다 — 사용자가 백엔드를 고쳤을 수 있다. */
  reset(): void {
    this.disabledReason = null;
    this.failures = 0;
    this.cache = null;
    this.inflight = null;
  }

  /**
   * 백그라운드 예열. 이미 같은 입력의 결과가 있거나 생성 중이면 아무것도 하지 않는다.
   * 호출자는 기다리지 않는다(fire-and-forget).
   */
  prewarm(input: AiInput): void {
    if (!this.isActive) return;
    if (this.cache?.key === input.key || this.inflight?.key === input.key) return;
    void this.start(input, BACKGROUND_TIMEOUT_MS).catch(() => undefined);
  }

  /**
   * 저장 시 조회. 캐시가 맞으면 즉시, 아니면 진행 중인 생성을(없으면 새로 시작해) `waitMs` 만 기다린다.
   * 못 받으면 null → 호출자가 기존 문구로 폴백한다. 시작한 생성은 계속 돌아 다음 저장에 쓰일 수 있다.
   */
  async subjectFor(input: AiInput, waitMs: number = SAVE_WAIT_MS): Promise<string | null> {
    if (!this.isActive) return null;
    if (this.cache?.key === input.key) return composeSubject(this.cache.subject, input.fileCount);

    const pending =
      this.inflight?.key === input.key ? this.inflight.promise : this.start(input, BACKGROUND_TIMEOUT_MS);
    const timeout = new Promise<null>((r) => setTimeout(() => r(null), waitMs));
    const summary = await Promise.race([pending.catch(() => null), timeout]);
    return summary ? composeSubject(summary, input.fileCount) : null;
  }

  /** 설정 [테스트] 버튼 — 실제 CLI 를 한 번 돌려 결과나 실패 사유를 문자열로 돌려준다. */
  async test(): Promise<{ ok: boolean; message: string }> {
    const cmd = this.resolveCommand();
    if (!cmd) return { ok: false, message: '실행할 CLI 를 찾지 못했습니다 (설치 여부와 명령을 확인하세요)' };
    const sample = [
      '## 변경 요약',
      ' 회의/주간회의.md | 3 +++',
      ' 프로젝트/기획.md | 2 +-',
      '',
      '## 노트 본문 변경',
      '+## 2026-08-04 주간회의',
      '+- 배포 일정 확정',
      '-초안',
      '+2차 기안 반영',
    ].join('\n');

    const res = await runAiCli({
      ...cmd,
      stdin: sample,
      timeoutMs: BACKGROUND_TIMEOUT_MS,
      cwd: this.ensureWorkDir(),
      env: { ...process.env, PATH: enrichedGitPath() },
    });
    if (!res.ok) return { ok: false, message: res.out };
    const subject = sanitizeSubject(res.out);
    if (!subject) return { ok: false, message: `응답을 제목으로 쓸 수 없습니다: ${res.out.trim().slice(0, 80)}` };
    return { ok: true, message: composeSubject(subject, 2) };
  }

  /** 실제 생성 1회. 성공하면 캐시에 넣고 요약 문자열을, 실패하면 null 을 돌린다. */
  private start(input: AiInput, timeoutMs: number): Promise<string | null> {
    const promise = this.generate(input, timeoutMs).finally(() => {
      if (this.inflight?.key === input.key) this.inflight = null;
    });
    this.inflight = { key: input.key, promise };
    return promise;
  }

  private async generate(input: AiInput, timeoutMs: number): Promise<string | null> {
    const cmd = this.resolveCommand();
    if (!cmd) return null;

    const res = await runAiCli({
      ...cmd,
      stdin: input.text,
      timeoutMs,
      cwd: this.ensureWorkDir(),
      env: { ...process.env, PATH: enrichedGitPath() },
    });
    if (!res.ok) return this.onFailure(res.out);

    const subject = sanitizeSubject(res.out);
    if (!subject) return this.onFailure(`응답을 제목으로 쓸 수 없음: ${res.out.trim().slice(0, 60)}`);

    this.failures = 0;
    this.cache = { key: input.key, subject };
    return subject;
  }

  /** 실패 누적 → 한계 도달 시 세션 중단(저장은 계속 정상 동작, 문구만 기존 방식). */
  private onFailure(reason: string): null {
    this.failures += 1;
    this.log(`AI 커밋 문구 실패(${this.failures}/${FAILURE_LIMIT}): ${reason}`);
    if (this.failures >= FAILURE_LIMIT) {
      this.disabledReason = reason;
      this.log('AI 커밋 문구를 이번 세션 동안 중단합니다 — 설정에서 백엔드를 확인하세요');
    }
    return null;
  }

  /** 설정 → 실행 파일 절대경로 + 인자. 못 찾으면 null. */
  private resolveCommand(): { bin: string; args: string[] } | null {
    const cfg = this.config();
    const path = enrichedGitPath();
    const isWindows = process.platform === 'win32';

    if (cfg.backendId === CUSTOM_BACKEND_ID) {
      const parsed = parseCustomCommand(cfg.customCommand);
      if (!parsed) return null;
      const bin = findExecutable(parsed.bin, path, isWindows);
      return bin ? { bin, args: [...parsed.args, PROMPT] } : null;
    }

    const backend = findBackend(cfg.backendId);
    if (!backend) return null;
    if (backend.needsModel && !cfg.model.trim()) return null;
    const bin = findExecutable(backend.bin, path, isWindows);
    return bin ? { bin, args: backend.args(PROMPT, cfg.model.trim()) } : null;
  }

  /**
   * AI CLI 를 실행할 cwd — vault 밖 임시 디렉터리.
   * 에이전틱 CLI(claude·codex 등)는 cwd 의 파일을 읽고 쓰려 들 수 있어, vault 경로 자체를 주지 않는다.
   */
  private ensureWorkDir(): string {
    if (!this.workDir) this.workDir = mkdtempSync(join(tmpdir(), 'ogs-ai-'));
    return this.workDir;
  }
}

/** 설정 UI 표시용 — 프리셋 목록(감지 여부는 호출자가 detectBackends 로 판단). */
export const BACKEND_CHOICES = AI_BACKENDS;
