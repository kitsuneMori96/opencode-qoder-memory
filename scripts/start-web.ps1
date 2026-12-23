param(
  [int]$Port = 0,
  [string]$Project = "",
  [string]$MemoryHome = "",
  [string]$BindHost = ""
)

$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

if ($MemoryHome) {
  $env:OPENCODE_MEMORY_HOME = $MemoryHome
} elseif (-not $env:OPENCODE_MEMORY_HOME) {
  $env:OPENCODE_MEMORY_HOME = Join-Path $env:USERPROFILE ".local\share\opencode\memory"
}

if ($Project) {
  $env:OPENCODE_MEMORY_PROJECT = $Project
} elseif (-not $env:OPENCODE_MEMORY_PROJECT) {
  $env:OPENCODE_MEMORY_PROJECT = $Root
}

if ($BindHost) {
  $env:OPENCODE_MEMORY_WEB_HOST = $BindHost
} elseif (-not $env:OPENCODE_MEMORY_WEB_HOST) {
  $env:OPENCODE_MEMORY_WEB_HOST = "127.0.0.1"
}

if ($Port -gt 0) {
  $env:OPENCODE_MEMORY_WEB_PORT = "$Port"
} elseif (-not $env:OPENCODE_MEMORY_WEB_PORT) {
  $env:OPENCODE_MEMORY_WEB_PORT = "8788"
}

& node (Join-Path $Root "src\web.mjs")
exit $LASTEXITCODE
