# Windows PowerShell 5.1 and PowerShell 7. Only install a standalone Codex Worker.
[CmdletBinding()]
param(
    [switch]$Check,
    [string]$Engine,
    [string]$Name,
    [ValidateSet('mxc','elevated')][string]$Sandbox,
    [ValidateSet('On','Off')][string]$FormalLeadAccess
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Use Windows PowerShell on the target Windows PC.' }
$revision = 'b00cf0a7954624b7005bf3a471642916821efae1'
$repository = 'https://github.com/togally/steer-autoloop-plugins.git'
$git = (Get-Command git.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$major = & $node -p "process.versions.node.split('.')[0]"
if ($LASTEXITCODE -ne 0 -or [int]$major -lt 24) { throw 'Install Node.js 24 or newer with npm.' }

$target = Join-Path ([IO.Path]::GetTempPath()) ('steer-' + [guid]::NewGuid().ToString('N'))
$previous = $env:STEER_WINDOWS_SANDBOX
New-Item -ItemType Directory -Path $target -ErrorAction Stop | Out-Null
try {
    Write-Host "Steer Windows Worker $revision"
    & $git -C $target init --quiet
    if ($LASTEXITCODE -ne 0) { throw 'Cannot initialize the temporary checkout.' }
    & $git -C $target fetch --quiet --depth=1 $repository $revision
    if ($LASTEXITCODE -ne 0) { throw 'Cannot fetch the published Steer Worker revision.' }
    & $git -C $target -c core.autocrlf=false -c core.longpaths=true checkout --quiet --detach $revision
    if ($LASTEXITCODE -ne 0) { throw 'Cannot check out the published Steer Worker revision.' }
    $actual = & $git -C $target rev-parse HEAD
    if ($LASTEXITCODE -ne 0 -or $actual -ne $revision) { throw 'Revision mismatch.' }
    if ($Sandbox) { $env:STEER_WINDOWS_SANDBOX = $Sandbox.ToLowerInvariant() }
    $verb = if ($Check) { 'check' } else { 'setup' }
    $parameters = @((Join-Path $target 'scripts\windows-worker.mjs'), $verb)
    if ($Engine) { $parameters += "--engine=$Engine" }
    if ($Name) { $parameters += "--name=$Name" }
    if ($FormalLeadAccess) { $parameters += "--formal-lead-access=$($FormalLeadAccess.ToLowerInvariant())" }
    & $node @parameters
    if ($LASTEXITCODE -ne 0) { throw 'Steer Windows Worker did not complete. Check the diagnostics above.' }
} finally {
    $env:STEER_WINDOWS_SANDBOX = $previous
    Remove-Item -LiteralPath $target -Recurse -Force
}
