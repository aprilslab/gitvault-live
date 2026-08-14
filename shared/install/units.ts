/**
 * 서비스 정의 문자열 생성 — launchd plist / systemd 유닛 / EnvironmentFile.
 * 순수 함수라 파일을 쓰지 않는다(쓰기는 manager 가 담당). 값은 반드시 이스케이프해서 넣는다.
 */

/** XML 텍스트 안전 삽입 (plist 값에 vault 경로·URL 이 들어간다). */
function xml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function darwinPlist(o: {
  label: string;
  nodeProgram: string;
  daemonJs: string;
  env: Record<string, string>;
  logFile: string;
}): string {
  const envXml = Object.entries(o.env)
    .map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(o.label)}</string>
  <key>ProgramArguments</key><array>
    <string>${xml(o.nodeProgram)}</string><string>${xml(o.daemonJs)}</string>
  </array>
  <key>EnvironmentVariables</key><dict>
${envXml}
  </dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(o.logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(o.logFile)}</string>
</dict></plist>
`;
}

/**
 * systemd 유닛 템플릿(`%i` = 인스턴스 이름).
 *
 * [CRITICAL] system 모드(`--system`)는 유닛이 root 로 뜬다 — vault 는 보통 일반 사용자 소유라
 * 그대로 두면 git 이 매 사이클 "detected dubious ownership in repository" 로 중단하고, `.git` 에
 * 쓰인 것들이 root 소유가 되어 사용자 본인의 git 까지 망가진다. push 실패는 로그에만 남으므로
 * (CLAUDE.md: 조용한 실패) 동기화가 멈춘 줄도 모른다. 그래서 `User=`·`Environment=HOME=` 을
 * 반드시 심는다. HOME 은 git credential helper·`~/.gitconfig` 탐색에 필요하다.
 * user 모드(`systemd --user`)는 이미 그 사용자 세션에서 도므로 `User=` 를 넣지 않는다(넣으면 오류).
 */
export function systemdUnit(o: {
  nodeProgram: string;
  daemonJs: string;
  /** `%i` 를 포함한 EnvironmentFile 경로 템플릿(인스턴스별 파일). */
  envFileTemplate: string;
  system: boolean;
  /** system 모드에서 daemon 을 돌릴 사용자(= 설치를 부른 사용자, vault 소유자). */
  user?: string;
  /** system 모드에서 심을 HOME. */
  home?: string;
}): string {
  const serviceLines = [
    'Type=simple',
    ...(o.system && o.home ? [`Environment=HOME=${o.home}`] : []),
    `EnvironmentFile=${o.envFileTemplate}`,
    `ExecStart=${o.nodeProgram} ${o.daemonJs}`,
    'Restart=always',
    'RestartSec=5',
    ...(o.system && o.user ? [`User=${o.user}`, 'NoNewPrivileges=true'] : []),
  ];
  return `[Unit]
Description=gitvault-live daemon (%i vault)
After=network-online.target
Wants=network-online.target

[Service]
${serviceLines.join('\n')}

[Install]
WantedBy=${o.system ? 'multi-user.target' : 'default.target'}
`;
}

/**
 * systemd EnvironmentFile 내용.
 *
 * 값에 줄바꿈이 들어가면(예: 사용자가 자유 입력하는 `AI_COMMAND`) systemd 가 파싱을 거부해 유닛이
 * 아예 뜨지 않는데, 그 실패는 journal 에만 남아 사용자에게 안 보인다 → 파일을 쓰기 전에 여기서
 * 크게 실패시킨다(조용히 잘라 쓰면 의도와 다른 명령이 심긴다).
 */
export function envFileContent(env: Record<string, string>): string {
  for (const [k, v] of Object.entries(env)) {
    if (/[\r\n]/.test(v)) {
      throw new Error(`환경변수 ${k} 값에 줄바꿈이 있어 서비스 설정 파일을 만들 수 없습니다 — 한 줄로 고치세요`);
    }
  }
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n') + '\n';
}
