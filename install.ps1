# Install Skillset. Needs Node.js >= 22.20.0, npm and git.
#   irm https://skillset.itsmeyaw.id/install.ps1 | iex
# Pin a version: $env:SKILLSET_VERSION = '0.4.1'; irm <url> | iex
# Everything is inside one script block, so a truncated download runs nothing.
# npm.cmd and skillset.cmd are called by name: the .ps1 shims fail under the default Restricted execution policy.

& {
  # Windows PowerShell 5.1 turns native stderr into terminating errors when this is 'Stop'.
  $ErrorActionPreference = 'Continue'
  $pkg = '@itsmeyaw/skillset'
  $version = if ($env:SKILLSET_VERSION) { $env:SKILLSET_VERSION } else { 'latest' }
  $problems = @()

  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    $problems += 'git not found. Install it from https://git-scm.com/downloads'
  }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    $problems += 'node not found. Install Node.js 22.20.0 or later from https://nodejs.org'
  } elseif ([version]((node --version) -replace '^v|-.*$', '') -lt [version]'22.20.0') {
    $problems += "node $(node --version) is too old. Skillset needs 22.20.0 or later (https://nodejs.org)"
  } elseif (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
    $problems += 'npm not found. It ships with Node.js (https://nodejs.org)'
  }
  if ($problems) {
    throw "Cannot install Skillset:`n  - $($problems -join "`n  - ")"
  }

  Write-Host "Installing $pkg@$version ..."
  $out = npm.cmd install -g "$pkg@$version" 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) {
    $hint = ''
    if ($out -match 'EACCES|EPERM') {
      $hint = @(
        '',
        'npm cannot write to its global directory. Either:',
        '  - use a Node version manager (https://github.com/coreybutler/nvm-windows or https://fnm.vercel.app), or',
        '  - install somewhere you own: npm config set prefix "$env:APPDATA\npm"'
      ) -join "`n"
    }
    throw "npm install failed:`n$out$hint"
  }

  # On Windows the npm global bin directory is the prefix itself.
  $dir = (npm.cmd prefix -g | Out-String).Trim()
  $onPath = (($env:PATH -split ';') | ForEach-Object { $_.TrimEnd('\') }) -contains $dir.TrimEnd('\')
  if (-not $onPath) {
    Write-Warning "$dir is not on your PATH. Add it in Environment Variables, then restart your terminal."
  }

  $shim = Join-Path $dir 'skillset.cmd'
  if (-not (Test-Path $shim)) {
    throw "$pkg installed, but $shim was not found."
  }
  $installed = (& $shim --version 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) {
    throw "$pkg installed, but '$shim --version' failed:`n$installed"
  }
  Write-Host ''
  Write-Host "Installed: $installed"
  Write-Host "Run 'skillset --help' to see the commands."
  Write-Host ''
  Write-Host 'To enable shell completion:'
  Write-Host '  skillset --completions powershell > "$HOME\skillset-completion.ps1"'
  Write-Host '  then add this line to your $PROFILE: . "$HOME\skillset-completion.ps1"'
}
