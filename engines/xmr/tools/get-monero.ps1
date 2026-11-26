# Fetches the Monero CLI OUTSIDE this repository, and refuses to install it
# unless its SHA256 matches the hash the Monero project publishes.
#
# The download is a ~90 MB artifact, not a project file, so it goes to the user
# temp area and the repo stays lean.
#
# SECURITY NOTE: this checks the hash against https://www.getmonero.org/downloads/hashes.txt
# over TLS. That list is itself signed with the maintainer's GPG key. Checking
# that signature by hand is strictly stronger than what this script does, and is
# worth doing before running these binaries against a mainnet wallet:
#   https://www.getmonero.org/resources/user-guides/verification-allos-advanced.html

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$version = if ($env:MONERO_VERSION) { $env:MONERO_VERSION } else { 'v0.18.5.1' }
$file = "monero-win-x64-$version.zip"
$dest = Join-Path $env:LOCALAPPDATA 'monero-cli'
$zip = Join-Path $env:TEMP $file
$url = "https://downloads.getmonero.org/cli/$file"

# 1. What does the project say this file should hash to?
Write-Host 'Fetching the published hash list…'
$hashes = (Invoke-WebRequest -Uri 'https://www.getmonero.org/downloads/hashes.txt' -UseBasicParsing).Content
$expected = ($hashes -split "`n" |
  Where-Object { $_ -match [regex]::Escape($file) } |
  ForEach-Object { ($_ -split '\s+')[0] } |
  Select-Object -First 1)

if (-not $expected) {
  Write-Error "The published hash list has no entry for $file. It is probably not the current release. Set MONERO_VERSION to a version that appears in https://www.getmonero.org/downloads/hashes.txt and run this again. Refusing to install an unverifiable binary."
  exit 1
}
Write-Host "Published SHA256: $expected"

# 2. Download it if it is not already here.
if (-not (Test-Path $zip)) {
  Write-Host "Downloading $url"
  Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
}

# 3. Fail closed on any mismatch, and delete the bad file so a later run cannot
#    pick it up by accident.
$actual = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower()
Write-Host "Downloaded SHA256: $actual"
if ($actual -ne $expected.ToLower()) {
  Remove-Item -Force $zip
  Write-Error "HASH MISMATCH. The downloaded file did not match the hash Monero publishes, so it has been deleted and nothing was installed. Do not run any binary from that download."
  exit 1
}
Write-Host 'Hash verified.'

# 4. Install.
New-Item -ItemType Directory -Force -Path $dest | Out-Null
$staging = Join-Path $env:TEMP 'monero-extract'
Remove-Item -Recurse -Force $staging -ErrorAction SilentlyContinue
Expand-Archive -Path $zip -DestinationPath $staging -Force
Get-ChildItem -Recurse -Path $staging -Filter '*.exe' |
  ForEach-Object { Copy-Item $_.FullName -Destination $dest -Force }
Remove-Item -Recurse -Force $staging -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "Verified binaries are in $dest"
Write-Host ""
Write-Host 'Serve a stagenet wallet over RPC (no chain sync: it uses a public stagenet node):'
Write-Host "  & '$dest\monero-wallet-rpc.exe' --stagenet --daemon-address stagenet.community.rino.io:38081 --trusted-daemon --wallet-dir wallet --rpc-bind-port 38083 --disable-rpc-login"
Write-Host ''
Write-Host 'Then create the wallet through its own RPC:'
Write-Host '  node tools/stagenet-setup.mjs'
