$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class FixtureWindow {
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr handle);
    [DllImport("user32.dll")] private static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);

    public static void PressWatchlistShortcut() {
        keybd_event(0x12, 0, 0, UIntPtr.Zero);
        keybd_event(0x5a, 0, 0, UIntPtr.Zero);
        keybd_event(0x5a, 0, 2, UIntPtr.Zero);
        keybd_event(0x12, 0, 2, UIntPtr.Zero);
    }
}
'@

$root = Join-Path $env:RUNNER_TEMP 'updater-fixture'
$installDir = Join-Path $root 'install'
$appPath = Join-Path $installDir 'stock-fund-tauri.exe'
$logPath = Join-Path $root 'requests.ndjson'
$windowHandle = [IntPtr]::Zero

function Wait-For([string]$Label, [scriptblock]$Read, [int]$Seconds = 45) {
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        try {
            $result = & $Read
            if ($result) { return $result }
        } catch [System.Windows.Automation.ElementNotAvailableException] {
            # The updater closes the old window before the new process launches.
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Timed out: $Label"
}

function Get-Version {
    $info = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($appPath)
    return "$($info.FileMajorPart).$($info.FileMinorPart).$($info.FileBuildPart)"
}

function Find-Control([string]$Name, [System.Windows.Automation.ControlType]$ControlType) {
    $window = [System.Windows.Automation.AutomationElement]::FromHandle($windowHandle)
    [System.Windows.Automation.Condition]$condition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::NameProperty, $Name)
    if ($ControlType) {
        $typeCondition = [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $ControlType)
        $condition = [System.Windows.Automation.AndCondition]::new($condition, $typeCondition)
    }
    return $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
}

function Press([string]$Name) {
    $control = Wait-For $Name {
        $item = Find-Control $Name ([System.Windows.Automation.ControlType]::Button)
        if ($item -and $item.Current.IsEnabled) { $item }
    }
    Write-Host "Clicking $Name"
    $control.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}

function Check-Pinned([bool]$Set) {
    $control = Wait-For 'window pin checkbox' { Find-Control '窗口置顶' ([System.Windows.Automation.ControlType]::CheckBox) }
    $toggle = $control.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
    if ($Set) {
        if ($toggle.Current.ToggleState -ne 'Off') { throw 'Expected new fixture data to start unpinned' }
        $toggle.Toggle()
    }
    $null = Wait-For 'window pin enabled' { $toggle.Current.ToggleState -eq 'On' } 10
}

function Read-Requests {
    if (Test-Path $logPath) {
        foreach ($line in Get-Content $logPath) {
            try { ConvertFrom-Json $line -ErrorAction Stop } catch {
                # Open file may contain a partially written final record. Re-read on the next poll.
            }
        }
    }
}

function Set-FeedMode([string]$Mode) {
    [IO.File]::WriteAllText((Join-Path $root "mode-$Mode"), '')
}

function Assert-OldVersion {
    if ($original.HasExited -or (Get-Version) -ne '0.1.3') {
        throw 'Old PID and disk version did not survive until user confirmation'
    }
}

$oldInstaller = Join-Path $root '0.1.3.exe'
$installed = Start-Process -FilePath $oldInstaller -ArgumentList "/S /D=$installDir" -PassThru -Wait
if ($installed.ExitCode -ne 0 -or !(Test-Path $appPath) -or (Get-Version) -ne '0.1.3') {
    throw 'Old NSIS installer did not install v0.1.3'
}
$reader = [IO.BinaryReader]::new([IO.File]::OpenRead($appPath))
try {
    $reader.BaseStream.Position = 0x3c
    $reader.BaseStream.Position = $reader.ReadUInt32()
    if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) {
        throw 'Installed executable is not an x64 PE'
    }
} finally { $reader.Dispose() }

Set-FeedMode 'initial'
$feedScript = (Resolve-Path './tests/release/windows-fixture-feed.py').Path
$server = Start-Process -FilePath (Get-Command python.exe).Source -ArgumentList @('-u', ('"{0}"' -f $feedScript), ('"{0}"' -f $root)) -PassThru
try {
    $null = Wait-For 'loopback feed ready' { Test-Path (Join-Path $root 'feed-ready.txt') }
    $original = Start-Process -FilePath $appPath -PassThru
    $windowHandle = Wait-For 'initial native window' {
        $original.Refresh()
        $handle = $original.MainWindowHandle
        if ($handle -ne [IntPtr]::Zero) { $handle }
    }
    $null = Wait-For 'startup manifest request' { Read-Requests | Where-Object { $_.path -eq '/latest.json' -and $_.code -eq 204 } }
    Press '设置'
    $null = Wait-For 'running version 0.1.3 in settings' { Find-Control '当前版本 0.1.3' }
    Check-Pinned $true
    Press '保存设置'
    Press '设置'
    Check-Pinned $false
    Write-Host "PID $($original.Id), version $(Get-Version): saved and read back window pin."

    Set-FeedMode 'bad'
    $null = Wait-For 'bad-signature package served' { Read-Requests | Where-Object path -eq '/bad.exe' }
    $signatureFailure = Wait-For 'signature failure in native WebView accessibility tree' {
        $window = [System.Windows.Automation.AutomationElement]::FromHandle($windowHandle)
        $controls = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($item in $controls) {
            if ($item.Current.Name -match '(?i)signature|verification') { return $item.Current.Name }
        }
    }
    if (Find-Control '安装更新' ([System.Windows.Automation.ControlType]::Button)) {
        throw 'Bad signed body must not expose installation'
    }
    Assert-OldVersion
    Write-Host "Corrupted body rejected ($signatureFailure); no Install button was present."

    Set-FeedMode 'good'
    Write-Host "Waiting for native progress with HWND $windowHandle visible."
    $previous = -1
    for ($i = 0; $i -lt 2; $i++) {
        $next = Wait-For 'advancing determinate progress with bytes' {
            $window = [System.Windows.Automation.AutomationElement]::FromHandle($windowHandle)
            $controls = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
            foreach ($item in $controls) {
                $name = $item.Current.Name
                if ($name -match '^(\d+)% .* (B|KiB|MiB) / .* (B|KiB|MiB)$' -and [int]$Matches[1] -gt $previous -and [int]$Matches[1] -lt 100) {
                    return @{ Percent = [int]$Matches[1]; Text = $name }
                }
            }
        }
        $previous = $next.Percent
        Write-Host "Native update progress: $($next.Text)"
        $null = Wait-For 'target version label' { Find-Control '正在下载版本 0.1.4…' }
        if (Find-Control '安装更新' ([System.Windows.Automation.ControlType]::Button)) { throw 'Install is available during transfer' }
        Assert-OldVersion
    }
    if (!$original.CloseMainWindow()) { throw 'Could not send native WM_CLOSE during the transfer' }
    $null = Wait-For 'window hidden by CloseRequested while transfer is in progress' {
        if (Read-Requests | Where-Object path -eq '/good.exe') { throw 'Transfer completed before native hide was confirmed' }
        ![FixtureWindow]::IsWindowVisible($windowHandle)
    } 5
    Assert-OldVersion
    Write-Host "Native WM_CLOSE hid HWND $windowHandle before the transfer completed."
    $download = Wait-For 'valid package served while window is hidden' { Read-Requests | Where-Object path -eq '/good.exe' | Select-Object -First 1 }
    if ($download.code -ne 200 -or $download.bytes -ne (Get-Item (Join-Path $root '0.1.4.exe')).Length) {
        throw 'Valid installer transfer did not complete'
    }
    $null = Wait-For 'two subsequent polling requests' {
        @(Read-Requests | Where-Object { $_.path -eq '/latest.json' -and $_.finished -gt $download.finished }).Count -ge 2
    }
    if ([FixtureWindow]::IsWindowVisible($windowHandle)) { throw 'Window was visible during the hidden download' }
    if (@(Read-Requests | Where-Object path -eq '/good.exe').Count -ne 1) { throw 'Expected one valid package download before user confirmation' }
    Assert-OldVersion
    Write-Host "Hidden: one complete $($download.bytes)-byte transfer and two later polls, PID $($original.Id), disk $(Get-Version)."
    [FixtureWindow]::PressWatchlistShortcut()
    $null = Wait-For 'same native window restored by product Alt+Z shortcut' {
        [FixtureWindow]::IsWindowVisible($windowHandle)
    } 10
    $null = Wait-For 'native confirmed download-complete label' { Find-Control '版本 0.1.4 已通过验签，可安装' }
    Press '设置'
    $null = Wait-For 'still running 0.1.3 immediately before installation' { Find-Control '当前版本 0.1.3' }
    Assert-OldVersion
    Press '安装更新'
    $null = Wait-For 'installer took over and old PID exited' { $original.HasExited } 120
    $updated = Wait-For 'installer relaunched new PID with new disk version' {
        Get-Process -Name stock-fund-tauri -ErrorAction SilentlyContinue | Where-Object {
            $_.Id -ne $original.Id -and $_.Path -eq $appPath -and $_.MainWindowHandle -ne [IntPtr]::Zero -and (Get-Version) -eq '0.1.4'
        } | Select-Object -First 1
    } 180
    $windowHandle = $updated.MainWindowHandle
    Press '设置'
    $null = Wait-For 'running version 0.1.4 in settings' { Find-Control '当前版本 0.1.4' }
    Check-Pinned $false
    if (@(Read-Requests | Where-Object path -eq '/good.exe').Count -ne 1) { throw 'Install/relaunch repeated the download' }
    Write-Host "PASS: installer relaunched PID $($updated.Id), replacing $($original.Id); disk $(Get-Version), window pin retained, one valid package request."
} catch {
    Write-Host ('Native diagnostics: HWND={0}, visible={1}, original PID={2}, disk={3}' -f
        $windowHandle, [FixtureWindow]::IsWindowVisible($windowHandle), $original.Id, (Get-Version))
    if ($windowHandle -ne [IntPtr]::Zero -and [FixtureWindow]::IsWindowVisible($windowHandle)) {
        try {
            $diagnosticWindow = [System.Windows.Automation.AutomationElement]::FromHandle($windowHandle)
            $diagnosticWindow.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) |
                ForEach-Object { $_.Current.Name } | Where-Object { $_ } | Select-Object -First 60 | Write-Host
        } catch {
            Write-Host "Could not read UI Automation diagnostics: $_"
        }
    }
    throw
} finally {
    Write-Host 'Loopback requests:'
    Read-Requests | ConvertTo-Json -Compress | Write-Host
    if ($server -and !$server.HasExited) { Stop-Process -Id $server.Id }
    Get-Process -Name stock-fund-tauri -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $appPath } | Stop-Process -ErrorAction SilentlyContinue
}
