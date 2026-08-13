/**
 * 커밋 문구 생성에 쓸 AI CLI 프리셋 + PATH 감지.
 *
 * diff 는 항상 **stdin** 으로 넘긴다(인자 길이 제한·인용 문제 회피). 각 CLI 는 프롬프트를 인자로 받는다.
 * 플래그는 CLI 버전에 따라 달라질 수 있어 설정의 [테스트] 버튼으로 각자 확인하게 한다 —
 * 틀려도 피해는 폴백(기존 `저장: <이름> <ISO>`)뿐이다.
 */
import { existsSync, statSync } from 'fs';
import { join, delimiter } from 'path';

export interface AiBackend {
  id: string;
  /** 설정 드롭다운 표시명. */
  label: string;
  /** PATH 에서 찾을 실행파일 이름. */
  bin: string;
  /** 실행 인자. prompt 는 인자로, diff 는 stdin 으로 간다. */
  args: (prompt: string, model: string) => string[];
  /** 모델명 입력이 필수인가(ollama). */
  needsModel?: boolean;
}

/** 에이전틱 CLI — 무겁지만 이미 깔아둔 사용자가 많다. vault 밖 cwd 에서 실행해 파일 접근을 막는다. */
const AGENTIC: AiBackend[] = [
  { id: 'claude', label: 'Claude Code (claude)', bin: 'claude', args: (p) => ['-p', p] },
  { id: 'codex', label: 'OpenAI Codex (codex)', bin: 'codex', args: (p) => ['exec', p] },
  { id: 'gemini', label: 'Gemini CLI (gemini)', bin: 'gemini', args: (p) => ['-p', p] },
  { id: 'copilot', label: 'GitHub Copilot (copilot)', bin: 'copilot', args: (p) => ['-p', p] },
  { id: 'cursor-agent', label: 'Cursor Agent (cursor-agent)', bin: 'cursor-agent', args: (p) => ['-p', p] },
  { id: 'opencode', label: 'opencode', bin: 'opencode', args: (p) => ['run', p] },
  { id: 'amp', label: 'Amp (amp)', bin: 'amp', args: (p) => ['-x', p] },
  { id: 'qwen', label: 'Qwen Code (qwen)', bin: 'qwen', args: (p) => ['-p', p] },
];

/** 경량 프롬프트 CLI — 부팅이 가벼워 이 용도에 가장 잘 맞는다. */
const LIGHT: AiBackend[] = [
  { id: 'llm', label: 'llm (Simon Willison)', bin: 'llm', args: (p) => ['-s', p] },
  { id: 'mods', label: 'mods (Charm)', bin: 'mods', args: (p) => [p] },
  { id: 'sgpt', label: 'shell-gpt (sgpt)', bin: 'sgpt', args: (p) => [p] },
  { id: 'aichat', label: 'aichat', bin: 'aichat', args: (p) => [p] },
];

/** 로컬 모델 — 외부 전송이 없다. 대신 기기 성능에 따라 매우 느릴 수 있다. */
const LOCAL: AiBackend[] = [
  { id: 'ollama', label: 'Ollama (로컬)', bin: 'ollama', args: (_p, model) => ['run', model], needsModel: true },
];

export const AI_BACKENDS: AiBackend[] = [...AGENTIC, ...LIGHT, ...LOCAL];

/** 사용자가 명령을 직접 지정하는 탈출구. 프리셋 플래그가 맞지 않는 CLI·버전 대응. */
export const CUSTOM_BACKEND_ID = 'custom';

export function findBackend(id: string): AiBackend | undefined {
  return AI_BACKENDS.find((b) => b.id === id);
}

/**
 * PATH 에서 실행파일 절대경로를 찾는다. Windows 는 npm shim(`claude.cmd`) 때문에 확장자를 붙여 찾아야 한다
 * (`execFile` 은 확장자 없는 shim 을 실행하지 못한다). shell 은 쓰지 않는다 — 인젝션 회피.
 */
export function findExecutable(bin: string, pathEnv: string, isWindows: boolean): string | null {
  const exts = isWindows ? ['.cmd', '.exe', '.bat', ''] : [''];
  const isFile = (p: string): boolean => {
    try {
      return existsSync(p) && statSync(p).isFile();
    } catch {
      return false; // 접근 불가 경로
    }
  };

  // 경로가 포함된 지정(`/usr/local/bin/mods`, `./bin/ai`)은 PATH 탐색 대상이 아니다 — 그대로 확인한다.
  if (bin.includes('/') || (isWindows && bin.includes('\\'))) {
    for (const ext of exts) if (isFile(bin + ext)) return bin + ext;
    return null;
  }

  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const full = join(dir, bin + ext);
      if (isFile(full)) return full;
    }
  }
  return null;
}

/** PATH 에 실제로 존재하는 백엔드 id 목록. 설정 드롭다운은 이 목록만 활성화한다. */
export function detectBackends(pathEnv: string, isWindows: boolean): string[] {
  return AI_BACKENDS.filter((b) => findExecutable(b.bin, pathEnv, isWindows) !== null).map((b) => b.id);
}

/**
 * 직접 입력 명령을 실행파일 + 인자로 쪼갠다. 따옴표 없는 단순 공백 분리 —
 * 프롬프트는 코드가 뒤에 붙이므로 사용자는 `mods -m gpt-4` 처럼 앞부분만 적으면 된다.
 */
export function parseCustomCommand(cmd: string): { bin: string; args: string[] } | null {
  const parts = cmd.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  return { bin: parts[0], args: parts.slice(1) };
}
