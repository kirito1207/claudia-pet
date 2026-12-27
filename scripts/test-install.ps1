# install.ps1 and uninstall.ps1 must leave folders that only share claudia-pet's names alone.
# Runs both in a temporary user profile; nothing outside it is touched and no pet is started.
#   pwsh -NoProfile -File scripts\test-install.ps1
$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ('claudia-install-test-' + [guid]::NewGuid().ToString('N'))
$pwsh = (Get-Process -Id $PID).Path
$saved = $env:LOCALAPPDATA, $env:USERPROFILE

function Reset {
    if (Test-Path $root) { Remove-Item -LiteralPath $root -Recurse -Force }
    $env:LOCALAPPDATA = Join-Path $root 'Local'; $env:USERPROFILE = Join-Path $root 'Home'
    New-Item -ItemType Directory -Force $env:LOCALAPPDATA, $env:USERPROFILE | Out-Null
}
function Put([string]$path, [string]$text = 'x') {
    $file = Join-Path $root $path
    New-Item -ItemType Directory -Force (Split-Path $file) | Out-Null
    Set-Content -LiteralPath $file -Value $text
}
function Program([string]$folder, [string]$name) { Put "Local\Programs\$folder\plugin\.claude-plugin\plugin.json" "{ `"name`": `"$name`" }"; Put "Local\Programs\$folder\web\index.html" }
function Run([string]$script, [string[]]$more = @()) {
    $out = & $pwsh -NoProfile -NonInteractive -File (Join-Path $PSScriptRoot $script) @more 2>&1 | Out-String
    @{ code = $LASTEXITCODE; out = $out }
}
function Check([bool]$ok, [string]$what) { if (-not $ok) { throw $what } }
function Has([string]$path) { Test-Path -LiteralPath (Join-Path $root $path) }

try {
    # folders of someone else
    Reset
    Put 'Local\Programs\Claudia\Claudia.exe'; Put 'Local\Programs\Claudia\notes.txt'; Put 'Local\Claudia\settings.json'
    Put 'Local\Programs\claudia-pet\thesis.docx'; Put 'Home\.claudia\settings.json'
    $r = Run 'install.ps1'
    Check ($r.code -ne 0) 'install.ps1 mirrored into a folder that is not its own'
    $r = Run 'uninstall.ps1' '-KeepData'
    Check ($r.code -eq 0) "uninstall.ps1 -KeepData failed: $($r.out)"
    Check ((Has 'Home\.claudia\settings.json') -and (Has 'Local\Claudia\settings.json')) '-KeepData did not keep the data'
    $r = Run 'uninstall.ps1'
    Check ($r.code -eq 0) "uninstall.ps1 failed: $($r.out)"
    foreach ($f in 'Local\Programs\Claudia\Claudia.exe', 'Local\Programs\Claudia\notes.txt', 'Local\Claudia\settings.json', 'Local\Programs\claudia-pet\thesis.docx') { Check (Has $f) "deleted a file that is not claudia-pet's: $f" }
    Check ($r.out -match 'kept ') 'the kept folders were not mentioned'
    Check (-not (Has 'Home\.claudia')) 'its own data was left behind'

    # its own, old and new
    Reset
    Program 'claudia-pet' 'claudia-pet'; Program 'Claudia' 'claudia'
    Put 'Local\Claudia\windows.log'; Put 'Local\Claudia\settings.json'; Put 'Home\.claudia\settings.json'
    $r = Run 'uninstall.ps1'
    Check ($r.code -eq 0) "uninstall.ps1 failed: $($r.out)"
    foreach ($d in 'Local\Programs\claudia-pet', 'Local\Programs\Claudia', 'Local\Claudia', 'Home\.claudia') { Check (-not (Has $d)) "left behind: $d" }

    # its own folder, with a file someone put into it
    Reset
    Program 'claudia-pet' 'claudia-pet'; Put 'Local\Programs\claudia-pet\thesis.docx'; Put 'Local\Programs\claudia-pet\my notes\a.txt'; Put 'Local\Programs\claudia-pet\claudia-pet.exe.config'
    $r = Run 'install.ps1'
    Check (($r.code -ne 0) -and (Has 'Local\Programs\claudia-pet\thesis.docx') -and (Has 'Local\Programs\claudia-pet\my notes\a.txt')) 'install.ps1 deleted files someone put into the program folder'
    $r = Run 'uninstall.ps1'
    Check ($r.code -eq 0) "uninstall.ps1 failed: $($r.out)"
    Check ((Has 'Local\Programs\claudia-pet\thesis.docx') -and (Has 'Local\Programs\claudia-pet\my notes\a.txt')) 'uninstall.ps1 deleted files someone put into the program folder'
    Check (-not (Has 'Local\Programs\claudia-pet\plugin') -and -not (Has 'Local\Programs\claudia-pet\claudia-pet.exe.config')) 'the program itself was left behind'
    Check ($r.out -match 'thesis\.docx') 'the kept files were not mentioned'

    'PASS: installing and uninstalling keep folders that only share the name, remove every version of its own, and keep files put next to it'
} finally {
    $env:LOCALAPPDATA, $env:USERPROFILE = $saved
    if (Test-Path $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
