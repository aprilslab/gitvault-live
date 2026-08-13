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

export function systemdUnit(o: {
  nodeProgram: string;
  daemonJs: string;
  /** `%i` 를 포함한 EnvironmentFile 경로 템플릿(인스턴스별 파일). */
  envFileTemplate: string;
  system: boolean;
}): string {
  return `[Unit]
Description=gitvault-live daemon (%i vault)
After=network-online.target

[Service]
Type=simple
EnvironmentFile=${o.envFileTemplate}
ExecStart=${o.nodeProgram} ${o.daemonJs}
Restart=always
RestartSec=5

[Install]
WantedBy=${o.system ? 'multi-user.target' : 'default.target'}
`;
}

export function envFileContent(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n') + '\n';
}
