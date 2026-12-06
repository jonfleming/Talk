# Prints the foreground window title and executable name as one JSON object per "query" line.
# The executable name is the file name ahk_exe matches, for example "notepad.exe".
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
$InformationPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$VerbosePreference = 'SilentlyContinue'

$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class TalkForeground {
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowTextLength(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool QueryFullProcessImageName(IntPtr hProcess, int flags, StringBuilder name, ref int size);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);
}
"@

function Write-Foreground {
  $hwnd = [TalkForeground]::GetForegroundWindow()
  $length = [TalkForeground]::GetWindowTextLength($hwnd)
  $titleBuilder = New-Object System.Text.StringBuilder ([Math]::Max($length + 1, 1))
  [void][TalkForeground]::GetWindowText($hwnd, $titleBuilder, $titleBuilder.Capacity)
  $title = $titleBuilder.ToString()

  $processId = [uint32]0
  [void][TalkForeground]::GetWindowThreadProcessId($hwnd, [ref]$processId)
  $exe = ''
  if ($processId -ne 0) {
    # PROCESS_QUERY_LIMITED_INFORMATION
    $handle = [TalkForeground]::OpenProcess(0x1000, $false, $processId)
    if ($handle -ne [IntPtr]::Zero) {
      try {
        $name = New-Object System.Text.StringBuilder 1024
        $size = $name.Capacity
        if ([TalkForeground]::QueryFullProcessImageName($handle, 0, $name, [ref]$size)) {
          $exe = [System.IO.Path]::GetFileName($name.ToString())
        }
      } finally {
        [void][TalkForeground]::CloseHandle($handle)
      }
    }
    if (-not $exe) {
      try {
        $process = Get-Process -Id $processId -ErrorAction Stop
        if ($process.Path) {
          $exe = [System.IO.Path]::GetFileName($process.Path)
        } elseif ($process.ProcessName) {
          $exe = "$($process.ProcessName).exe"
        }
      } catch {
        $exe = ''
      }
    }
  }

  @{ title = $title; exe = $exe } | ConvertTo-Json -Compress | ForEach-Object {
    [Console]::Out.WriteLine($_)
  }
  [Console]::Out.Flush()
}

[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) {
    break
  }
  if ($line.Trim() -ne 'query') {
    continue
  }
  try {
    Write-Foreground
  } catch {
    [Console]::Out.WriteLine('{"title":"","exe":""}')
    [Console]::Out.Flush()
  }
}
