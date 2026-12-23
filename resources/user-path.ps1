# Only write the user's raw PATH. The IDE process also inherits machine and session entries.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
$bin = $env:GBL_INSTALL_BIN
if ($bin -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)' -or $bin -match '[;%"\r\n]') {
    throw 'Invalid Go directory for the Windows PATH.'
}

function Test-PathEntry([string]$value) {
    $target = $bin.Replace('/', '\').TrimEnd('\')
    foreach ($entry in $value.Split(';')) {
        if ($entry.Trim().Trim('"').Replace('/', '\').TrimEnd('\') -eq $target) { return $true }
    }
    return $false
}

if (Test-PathEntry ([Environment]::GetEnvironmentVariable('Path', 'Machine'))) { return }

# Serialize updates from concurrent IDE windows, including windows in different products.
$mutex = [Threading.Mutex]::new($false, 'Local\GBL-UserPath')
try {
    try { $owned = $mutex.WaitOne(5000) }
    catch [Threading.AbandonedMutexException] { $owned = $true }
    if (-not $owned) { throw 'Timed out waiting for the user PATH.' }
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    try {
        $current = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
        if ($null -ne $current) {
            $kind = $key.GetValueKind('Path')
            if ($kind -notin 'String', 'ExpandString') { throw 'Unexpected registry type for user PATH.' }
            $expanded = if ($kind -eq 'ExpandString') { [Environment]::ExpandEnvironmentVariables($current) } else { $current }
            if (Test-PathEntry $expanded) { return }
        }
        $next = [string]$current
        if ($next -and !$next.EndsWith(';')) { $next += ';' }
        $next += $bin
        if ($next.Length -ge 32767) { throw 'User PATH would exceed the Windows limit.' }
        $key.SetValue('Path', $next, $kind)
    } finally {
        $key.Dispose()
    }
} finally {
    if ($owned) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}

# Explorer can pass the new PATH to future terminals. A delayed broadcast does not undo the write.
try {
    Add-Type -Namespace Gbl -Name Shell -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern System.IntPtr SendMessageTimeout(System.IntPtr window, uint message, System.IntPtr wParam,
    string lParam, uint flags, uint timeout, System.IntPtr result);
'@
    [void][Gbl.Shell]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [IntPtr]::Zero, 'Environment', 2, 1000, [IntPtr]::Zero)
} catch {
    # Some restricted sessions do not allow broadcasting WM_SETTINGCHANGE.
}
'updated'
