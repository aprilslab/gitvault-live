# gitvault-live 설치 (Windows / PowerShell)
#
#   플러그인:  .\install.ps1 plugin -Vault "C:\Users\me\Documents\my-vault"
#   daemon:    .\install.ps1 daemon -Vault "C:\vault" -Remote "https://github.com/OWNER/REPO.git"
#              (daemon 은 관리자 PowerShell 필요 — 작업 스케줄러 등록 권한)
#
# -Name <이름>  daemon 인스턴스 이름 (기본 vault 폴더명). vault 여러 개면 이걸로 분리
#               → 작업 gitvault-live-<name>, 배치/로그도 이름별
#
# 원격 실행(공개 repo):
#   irm https://raw.githubusercontent.com/aprilslab/gitvault-live/main/install.ps1 | iex; # 인자 필요 시 아래처럼
#   iwr -useb https://raw.githubusercontent.com/aprilslab/gitvault-live/main/install.ps1 -OutFile install.ps1; .\install.ps1 plugin -Vault "C:\...\vault"

param(
  [Parameter(Position=0)][ValidateSet('plugin','daemon')][string]$Mode,
  [string]$Vault,
  [string]$Remote,
  [string]$Token,
  [string]$Device,
  [string]$Name,
  [string]$Repo = "https://github.com/aprilslab/gitvault-live.git",
  [switch]$Purge   # 재설치 시 data.json(기기 설정·토큰)까지 완전 삭제 = fresh
)
$ErrorActionPreference = "Stop"
function Die($m){ Write-Error "✗ $m"; exit 1 }
function Info($m){ Write-Host "→ $m" }
function Have($c){ $null -ne (Get-Command $c -ErrorAction SilentlyContinue) }
function Slug($s){ (($s.ToLower() -replace '[^a-z0-9]+','-').Trim('-')) }

if (-not $Mode)  { Die "사용법: .\install.ps1 [plugin|daemon] -Vault <path> [...]" }
if ($Mode -eq 'daemon') {
  $IsAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $IsAdmin) { Die "daemon 설치는 관리자 PowerShell 필요 (작업 스케줄러 등록 권한). PowerShell 을 '관리자 권한으로 실행'으로 열고 다시 실행" }
}
if (-not (Have git))  { Die "git 필요" }
if (-not (Have node)) { Die "Node 18+ 필요 (node --version). https://nodejs.org 또는 winget install Git.Git / OpenJS.NodeJS.LTS" }
if (-not (Have npm))  { Die "npm 필요" }
if (-not $Vault) { Die "-Vault <path> 필수" }

# ── 소스 확보 ──────────────────────────────────────────────
if ((Test-Path package.json) -and (Select-String -Path package.json -Pattern 'gitvault-live' -Quiet)) {
  $Src = (Get-Location).Path
} else {
  $Src = Join-Path $env:TEMP "gitvault-live-src"
  Info "소스 clone: $Repo"
  if (Test-Path $Src) { Remove-Item -Recurse -Force $Src }
  git clone --depth 1 -q $Repo $Src
}
Set-Location $Src

Info "의존성 설치 + 빌드"
npm install --silent
npm run build --silent

# ── 플러그인 ────────────────────────────────────────────────
if ($Mode -eq 'plugin') {
  if (-not (Test-Path (Join-Path $Vault ".obsidian"))) { Die "vault 에 .obsidian 없음: $Vault (Obsidian 으로 한 번 연 폴더인지 확인)" }
  $Dest = Join-Path $Vault ".obsidian\plugins\gitvault-live"
  # 재설치: 기존 설치를 통째로 비워 오래된/orphan 파일 제거. 단 data.json(기기 deviceId·토큰)은
  # 기본 보존 — 지우면 기기 식별자가 바뀌어 wip 브랜치·커밋 주체가 흔들린다. -Purge 면 그것도 삭제(fresh).
  if (Test-Path $Dest) {
    $keep = $null
    $dataJson = Join-Path $Dest "data.json"
    if ((Test-Path $dataJson) -and (-not $Purge)) {
      $keep = [IO.Path]::GetTempFileName()
      Copy-Item $dataJson $keep -Force
    }
    Remove-Item -Recurse -Force $Dest
    Info ("기존 설치 정리(재설치)" + $(if ($keep) { " — data.json 보존" } elseif ($Purge) { " — -Purge: data.json 삭제" } else { "" }))
    New-Item -ItemType Directory -Force -Path $Dest | Out-Null
    if ($keep) { Copy-Item $keep $dataJson -Force; Remove-Item $keep -Force }
  }
  New-Item -ItemType Directory -Force -Path $Dest | Out-Null
  Copy-Item plugin\main.js, plugin\manifest.json, plugin\styles.css $Dest -Force
  Write-Host "✓ 플러그인 설치됨: $Dest"
  Write-Host "  다음: Obsidian → 설정 → 커뮤니티 플러그인 → 제한모드 해제 → gitvault-live 활성화 → repo URL+토큰 입력 → [연결 테스트]"
  exit 0
}

# ── daemon (작업 스케줄러) ──────────────────────────────────
if (-not (Test-Path daemon\dist\index.js)) { Die "daemon 빌드 산출물 없음" }
# 인스턴스 이름 = -Name, 기본은 vault 폴더명 slug. 한 머신에 vault 여러 개면 이걸로 분리.
if (-not $Name) { $Name = Slug (Split-Path $Vault -Leaf) }
if (-not $Name) { Die "-Name 유추 실패 — -Name <이름> 명시" }
# DEVICE_ID 기본 = <computer>-<name> → vault 마다 고유 identity
if (-not $Device) { $Device = (Slug $env:COMPUTERNAME) + "-" + $Name }
$RemoteEff = $Remote
if ($Token -and $Remote) { $RemoteEff = $Remote -replace '^https://', "https://$Token@" }
if (-not $RemoteEff) {
  try { $RemoteEff = (git -C $Vault remote get-url origin) } catch {}
  if (-not $RemoteEff) { Die "daemon: -Remote <url> 필수 (vault 에 origin 도 없음)" }
  else { Info "기존 origin 재사용 (토큰 미삽입 — git credential 사용)" }
}
Info "인스턴스: $Name (device=$Device, vault=$Vault)"

# 재설치: 실행 중이던 옛 인스턴스 정지(옛 daemon.js 를 물고 있는 프로세스 제거 → 깨끗한 재등록).
# schtasks /Create /F 는 작업 '정의'만 덮어쓰고 실행 중 프로세스는 안 죽인다.
# (작업이 없을 때 schtasks 가 stderr 를 내도 무시 — 멱등)
try { schtasks /End /TN "gitvault-live-$Name" 2>$null | Out-Null } catch {}

$Base = "C:\gitvault-live"
New-Item -ItemType Directory -Force -Path $Base | Out-Null
Copy-Item daemon\dist\index.js (Join-Path $Base "daemon.js") -Force
$NodeExe = (Get-Command node).Source

# vault별 실행 배치 + 로그 + 작업명
$Task = "gitvault-live-$Name"
$Cmd  = Join-Path $Base "run-daemon-$Name.cmd"
$Log  = "$Base\daemon-$Name.log"
# UTF-8(BOM 없음) + chcp 65001: vault 경로에 한글 있어도 안 깨짐 (ASCII 로 쓰면 한글 소실)
$CmdBody = @"
@echo off
chcp 65001 >nul
set VAULT_PATH=$Vault
set REMOTE=$RemoteEff
set DEVICE_ID=$Device
set DEBOUNCE_MS=3000
rem node 가 죽어도(크래시·업데이트 중 파일 교체) 10초 뒤 다시 띄운다 — 작업 스케줄러의
rem 재시작 정책은 '시작 실패'에만 반응하고 실행 중 종료에는 반응하지 않는다.
:loop
"$NodeExe" "$Base\daemon.js" >> "$Log" 2>&1
echo [gitvault-live] daemon 종료(코드 %ERRORLEVEL%) — 10초 뒤 재시작 >> "$Log"
timeout /t 10 /nobreak >nul
goto loop
"@
[IO.File]::WriteAllText($Cmd, $CmdBody, (New-Object System.Text.UTF8Encoding($false)))

# 로그인 시 시작. schtasks /Create 기본값은 상주 프로세스에 맞지 않아 Register-ScheduledTask 로 직접 지정:
#  - 배터리 조건: 기본은 '배터리면 시작 안 함 + 배터리로 바뀌면 중지' → 노트북에서 전원 뽑는 순간 daemon 이 죽고
#    다시 안 뜬다(실제로 이것 때문에 몇 주씩 동기화가 멈췄다). 둘 다 끈다.
#  - 실행 시간 제한: 기본 72시간 → 사흘 뒤 강제 종료. 무제한(0)으로.
#  - 트리거: ONSTART 는 /RP(암호) 없이 '로그온한 경우에만 실행' 작업이 되어 부팅 시점엔 못 뜬다 → AtLogOn.
$Action    = New-ScheduledTaskAction -Execute $Cmd
$Trigger   = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$Principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$Settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew -StartWhenAvailable
Register-ScheduledTask -TaskName $Task -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings -Force | Out-Null
Start-ScheduledTask -TaskName $Task
Write-Host "✓ daemon 상주 시작 (작업 스케줄러: $Task)"
Write-Host "  로그: Get-Content $Log -Wait   중지: schtasks /End /TN $Task; schtasks /Delete /TN $Task /F"
Write-Host "  로그인 세션 무관 상시 실행은 NSSM 권장 — INSTALL.md §3-3 참고"
