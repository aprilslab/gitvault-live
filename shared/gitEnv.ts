/**
 * git child process 에 넘길 환경. GitManager(simple-git)와 종료 정리(spawnSync)가 함께 쓴다.
 */

/**
 * 최소 PATH 환경에서 빠지는 표준 도구 경로 목록.
 * Electron(Obsidian) GUI 앱과 launchd/systemd 서비스는 둘 다 `/usr/bin:/bin` 수준의 최소 PATH 로
 * 뜨기 때문에 같은 목록이 필요하다 — 목록을 여기 하나만 두고 git child(enrichedGitPath)와
 * 서비스 env(shared/install/env.ts 의 servicePathEnv)가 함께 쓴다.
 */
export function standardToolPaths(home: string): string[] {
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  if (home) extra.push(`${home}/.local/bin`); // npm/pipx 로 깔린 CLI 가 여기 있는 경우
  return extra;
}

/**
 * 보강된 PATH. Electron(Obsidian) GUI 앱의 최소 PATH 에서 빠지는 표준 도구 경로(brew 등)를 앞에 붙여
 * git-lfs 같은 훅/필터 도구를 찾게 한다. 기존 PATH 는 뒤에 보존(중복 제거).
 */
export function enrichedGitPath(): string {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const extra = standardToolPaths(home);
  const cur = (process.env.PATH || '').split(':').filter(Boolean);
  return [...extra, ...cur.filter((p) => !extra.includes(p))].join(':');
}

/**
 * git child process 환경.
 * `GIT_TERMINAL_PROMPT=0` — 자격증명 프롬프트로 프로세스가 멈추는 것을 막는다. 종료 정리처럼
 * 사용자가 응답할 수 없는 시점에 원격 op 가 무한 대기하면 앱이 닫히지 않는다.
 */
export function gitChildEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PATH: enrichedGitPath(), GIT_TERMINAL_PROMPT: '0' };
}
