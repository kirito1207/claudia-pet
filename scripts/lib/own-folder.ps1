# Tells whether a folder is claudia-pet's own before install.ps1 mirrors into it or uninstall.ps1 deletes it.
# Another program, or the user, may have a folder of the same name.

# Program folder: every version, 0.1.0 "Claudia" included, carries its Claude Code plugin.
function Test-ClaudiaProgramFolder([string]$Path) {
    $manifest = Join-Path $Path 'plugin\.claude-plugin\plugin.json'
    if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { return $false }
    try { return (Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json).name -in 'claudia-pet', 'claudia' } catch { return $false }
}

# What sits at the top of a program folder and did not come with any version of the package: someone else put it there.
function Get-ForeignItems([string]$Path) {
    $ours = 'claudia-pet.exe', 'claudia-pet.exe.config', 'Claudia.exe', 'Claudia.exe.config', '.claudia-pet-build-output', 'AppIcon.ico',
        'LICENSE*', 'NOTICE*', 'VERSION', 'README*', 'Microsoft.Web.WebView2.*', 'WebView2*', 'characters', 'plugin', 'runtimes', 'web'
    Get-ChildItem -LiteralPath $Path -Force | Where-Object { $n = $_.Name; -not ($ours | Where-Object { $n -like $_ }) }
}

# Data folder of 0.1.0: its log next to its settings or state.
function Test-ClaudiaOldDataFolder([string]$Path) {
    (Test-Path -LiteralPath (Join-Path $Path 'windows.log') -PathType Leaf) -and
    ((Test-Path -LiteralPath (Join-Path $Path 'settings.json') -PathType Leaf) -or (Test-Path -LiteralPath (Join-Path $Path 'state') -PathType Container))
}

function Test-EmptyFolder([string]$Path) { -not (Get-ChildItem -LiteralPath $Path -Force | Select-Object -First 1) }
