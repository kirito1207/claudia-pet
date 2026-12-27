# Uninstall claudia-pet for the current user.
#
#   pwsh -NoProfile -File scripts\uninstall.ps1 [-KeepData]
#
# Removes both Claude integrations (only claudia-pet's own entries, including the old 0.1.0 "Claudia" ones;
# backups are made first), stops the pet, and deletes %LOCALAPPDATA%\Programs\claudia-pet
# (and the 0.1.0 location %LOCALAPPDATA%\Programs\Claudia).
# Settings and logs in %USERPROFILE%\.claudia (and the 0.1.0 location %LOCALAPPDATA%\Claudia)
# are deleted too unless -KeepData is given.
# Files someone else put into the program folder are kept.
# A folder of one of these names that is not recognized as claudia-pet's own is kept, with a warning.

param([switch]$KeepData)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\own-folder.ps1')
$dst = Join-Path $env:LOCALAPPDATA 'Programs\claudia-pet'
$oldDst = Join-Path $env:LOCALAPPDATA 'Programs\Claudia'
$data = Join-Path $env:USERPROFILE '.claudia'
$oldData = Join-Path $env:LOCALAPPDATA 'Claudia'
$exe = Join-Path $dst 'claudia-pet.exe'

if (Test-Path $exe) {
    $p = Start-Process -FilePath $exe -ArgumentList '--disconnect', 'all' -WindowStyle Hidden -PassThru -Wait
    if (Test-Path -LiteralPath (Join-Path $dst '.claudia-pet-build-output') -PathType Leaf) {
        if ($p.ExitCode -ne 0) { throw "Claude integration could not be fully removed (exit $($p.ExitCode)). The installed files and data were kept." }
        Write-Host 'Claude integrations removed (restart Claude to apply).'
    } else {
        # Older installs (0.2.0 and before) always exit 0, so the result cannot be checked; uninstall anyway.
        Write-Warning "This older install cannot report whether the integrations were removed. Check that ~\.claude\settings.json (env.CLAUDE_CODE_PLUGIN_DIRS) and Claude's claude_desktop_config.json (mcpServers) no longer point to claudia-pet."
    }
}
foreach ($name in 'claudia-pet', 'Claudia') {
    Get-Process $name -ErrorAction SilentlyContinue | Where-Object { try { $_.Path -like "$dst\*" -or $_.Path -like "$oldDst\*" } catch { $false } } | ForEach-Object { Stop-Process -Id $_.Id -Force }
}
Start-Sleep -Milliseconds 500
function Remove-Own([string]$d, [bool]$own) {
    if (-not (Test-Path -LiteralPath $d)) { return }
    if (-not $own -and -not (Test-EmptyFolder $d)) { Write-Warning "kept $d : it does not look like claudia-pet's. Delete it yourself if it is."; return }
    Remove-Item -LiteralPath $d -Recurse -Force
    Write-Host "removed $d"
}
foreach ($d in $dst, $oldDst) {
    $foreign = if (Test-ClaudiaProgramFolder $d) { Get-ForeignItems $d }
    if ($foreign) {   # the program goes, what someone else put next to it stays
        Get-ChildItem -LiteralPath $d -Force | Where-Object { $_.Name -notin $foreign.Name } | Remove-Item -Recurse -Force
        Write-Warning "kept in $d : $($foreign.Name -join ', ') (did not come with claudia-pet)"
    } else { Remove-Own $d (Test-ClaudiaProgramFolder $d) }
}
if (-not $KeepData) {
    Remove-Own $data $true
    Remove-Own $oldData (Test-ClaudiaOldDataFolder $oldData)
}
