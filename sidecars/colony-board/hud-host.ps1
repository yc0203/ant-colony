# Ant Colony Floating HUD - Native Windows WPF Host (Zero External Dependencies)
# Compatible with Windows PowerShell 5.1 (powershell.exe) and PowerShell 7+ (pwsh.exe)

[CmdletBinding()]
param(
    [string]$ApiBase = "http://127.0.0.1:39420",
    [string]$ColonyId = "",
    [ValidateSet("auto", "light", "dark")]
    [string]$Theme = "auto",
    [ValidateSet("frosted", "lumina", "aegis", "mochi", "tactile", "cyber", "tokusatsu", "meadow", "avengers")]
    [string]$Skin = "frosted",
    [int]$ParentPid = 0,
    [switch]$SelfTest
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# Normalize ApiBase & launch flags
$ApiBase = ($ApiBase + "").Trim().TrimEnd("/")
if (-not $ApiBase) { $ApiBase = "http://127.0.0.1:39420" }
$script:ExplicitTheme = $PSBoundParameters.ContainsKey("Theme") -and ($Theme -ne "auto")
$script:ExplicitSkin = $PSBoundParameters.ContainsKey("Skin")
$script:HudSkins = @("frosted", "lumina", "aegis", "mochi", "tactile", "cyber", "tokusatsu", "meadow", "avengers")
$script:ExplicitColonyId = ($ColonyId + "").Trim()

if ($ParentPid -le 0 -and $env:ANT_COLONY_HUD_PARENT_PID) {
    $parsedParentPid = 0
    if ([int]::TryParse($env:ANT_COLONY_HUD_PARENT_PID.Trim(), [ref]$parsedParentPid) -and $parsedParentPid -gt 0) {
        $ParentPid = $parsedParentPid
    }
}
$script:EffectiveParentPid = [Math]::Max(0, $ParentPid)

# ==============================================================================
# 1. Load Native WPF Assemblies & Localhost HTTP Tuning
# ==============================================================================
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase

try {
    [System.Net.ServicePointManager]::Expect100Continue = $false
    [System.Net.ServicePointManager]::UseNagleAlgorithm = $false
} catch { }

# ==============================================================================
# 2. C# 5.0 Native Helper (Win32 Multi-Monitor, Async HTTP, Named Pipe IPC)
# ==============================================================================
if (-not ("AntColonyHud.HttpHelper" -as [type])) {
    $csharpCode = @'
using System;
using System.Collections.Concurrent;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace AntColonyHud
{
    public class HttpResult
    {
        public bool Ok;
        public int StatusCode;
        public string Body;
        public string Error;
    }

    public static class HttpHelper
    {
        public static Task<HttpResult> PostJsonAsync(string url, string jsonBody, int timeoutMs)
        {
            return Task.Run(delegate()
            {
                HttpResult res = new HttpResult();
                try
                {
#pragma warning disable
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
#pragma warning restore
                    req.Method = "POST";
                    req.ContentType = "application/json; charset=utf-8";
                    req.Accept = "application/json";
                    req.Timeout = timeoutMs;
                    req.ReadWriteTimeout = timeoutMs;
                    req.Proxy = null;
                    req.KeepAlive = true;

                    byte[] payload = Encoding.UTF8.GetBytes(jsonBody ?? "{}");
                    req.ContentLength = payload.Length;
                    using (Stream reqStream = req.GetRequestStream())
                    {
                        reqStream.Write(payload, 0, payload.Length);
                    }

                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    {
                        res.StatusCode = (int)resp.StatusCode;
                        using (Stream respStream = resp.GetResponseStream())
                        {
                            if (respStream != null)
                            {
                                using (StreamReader reader = new StreamReader(respStream, Encoding.UTF8))
                                {
                                    res.Body = reader.ReadToEnd();
                                }
                            }
                        }
                        res.Ok = (res.StatusCode >= 200 && res.StatusCode < 300);
                    }
                }
                catch (WebException wex)
                {
                    HttpWebResponse errResp = wex.Response as HttpWebResponse;
                    if (errResp != null)
                    {
                        res.StatusCode = (int)errResp.StatusCode;
                        try
                        {
                            using (Stream s = errResp.GetResponseStream())
                            {
                                if (s != null)
                                {
                                    using (StreamReader r = new StreamReader(s, Encoding.UTF8))
                                    {
                                        res.Body = r.ReadToEnd();
                                    }
                                }
                            }
                        }
                        catch { }
                    }
                    res.Ok = false;
                    res.Error = wex.Message;
                }
                catch (Exception ex)
                {
                    res.Ok = false;
                    res.Error = ex.Message;
                }
                return res;
            });
        }

        public static Task<HttpResult> GetAsync(string url, int timeoutMs)
        {
            return Task.Run(delegate()
            {
                HttpResult res = new HttpResult();
                try
                {
#pragma warning disable
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
#pragma warning restore
                    req.Method = "GET";
                    req.Accept = "application/json";
                    req.Timeout = timeoutMs;
                    req.ReadWriteTimeout = timeoutMs;
                    req.Proxy = null;
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    {
                        res.StatusCode = (int)resp.StatusCode;
                        using (Stream s = resp.GetResponseStream())
                        {
                            if (s != null)
                            {
                                using (StreamReader r = new StreamReader(s, Encoding.UTF8))
                                {
                                    res.Body = r.ReadToEnd();
                                }
                            }
                        }
                        res.Ok = (res.StatusCode >= 200 && res.StatusCode < 300);
                    }
                }
                catch (Exception ex)
                {
                    res.Ok = false;
                    res.Error = ex.Message;
                }
                return res;
            });
        }
    }

    public static class NativeHelper
    {
        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int X;
            public int Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
        public struct MONITORINFO
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
        }

        private const uint MONITOR_DEFAULTTONEAREST = 2;
        private const int GWL_EXSTYLE = -20;
        public const int WS_EX_TOOLWINDOW = 0x00000080;
        public const int WS_EX_NOACTIVATE = 0x08000000;
        public const int WM_MOUSEACTIVATE = 0x0021;
        public const int MA_NOACTIVATE = 3;
        private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_NOMOVE = 0x0002;
        private const uint SWP_NOACTIVATE = 0x0010;
        private const uint SWP_SHOWWINDOW = 0x0040;
        private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        private const uint STILL_ACTIVE = 259;
        private const int ERROR_ACCESS_DENIED = 5;

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetCursorPos(out POINT lpPoint);

        [DllImport("user32.dll")]
        private static extern IntPtr MonitorFromPoint(POINT pt, uint dwFlags);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, int dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CloseHandle(IntPtr hObject);

        public static int[] GetCursorPosition()
        {
            POINT p;
            if (GetCursorPos(out p))
            {
                return new int[] { p.X, p.Y };
            }
            return new int[] { 0, 0 };
        }

        public static int[] GetMonitorWorkAreaPx(int x, int y)
        {
            POINT pt = new POINT();
            pt.X = x;
            pt.Y = y;
            IntPtr hMon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
            if (hMon != IntPtr.Zero)
            {
                MONITORINFO mi = new MONITORINFO();
                mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
                if (GetMonitorInfo(hMon, ref mi))
                {
                    return new int[] { mi.rcWork.Left, mi.rcWork.Top, mi.rcWork.Right, mi.rcWork.Bottom };
                }
            }
            return null;
        }

        public static void ApplyNoActivateOverlayStyle(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return;
            try
            {
                int exStyle = GetWindowLong(hwnd, GWL_EXSTYLE);
                SetWindowLong(hwnd, GWL_EXSTYLE, exStyle | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE);
            }
            catch { }
        }

        public static void HideFromAltTab(IntPtr hwnd)
        {
            ApplyNoActivateOverlayStyle(hwnd);
        }

        public static void RaiseTopMostNoActivate(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return;
            try
            {
                SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
            }
            catch { }
        }

        public static IntPtr NoActivateWndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
        {
            if (msg == WM_MOUSEACTIVATE)
            {
                handled = true;
                return new IntPtr(MA_NOACTIVATE);
            }
            return IntPtr.Zero;
        }

        public static bool IsProcessAlive(int pid)
        {
            if (pid <= 0) return true;
            IntPtr hProc = IntPtr.Zero;
            try
            {
                hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                if (hProc == IntPtr.Zero)
                {
                    int err = Marshal.GetLastWin32Error();
                    return (err == ERROR_ACCESS_DENIED);
                }
                uint exitCode = 0;
                if (GetExitCodeProcess(hProc, out exitCode))
                {
                    return (exitCode == STILL_ACTIVE);
                }
                return false;
            }
            catch
            {
                return false;
            }
            finally
            {
                if (hProc != IntPtr.Zero)
                {
                    try { CloseHandle(hProc); } catch { }
                }
            }
        }
    }

    public class PipeIpcServer : IDisposable
    {
        private readonly string _pipeName;
        private readonly ConcurrentQueue<string> _queue = new ConcurrentQueue<string>();
        private CancellationTokenSource _cts;
        private Task _loopTask;

        public PipeIpcServer(string pipeName)
        {
            _pipeName = pipeName;
        }

        public void Start()
        {
            if (_cts != null) return;
            _cts = new CancellationTokenSource();
            CancellationToken token = _cts.Token;
            _loopTask = Task.Run(delegate()
            {
                while (!token.IsCancellationRequested)
                {
                    NamedPipeServerStream server = null;
                    try
                    {
                        server = new NamedPipeServerStream(
                            _pipeName,
                            PipeDirection.In,
                            1,
                            PipeTransmissionMode.Byte,
                            PipeOptions.Asynchronous);

                        Task waitTask = Task.Factory.FromAsync(server.BeginWaitForConnection, server.EndWaitForConnection, null);
                        waitTask.Wait(token);

                        if (token.IsCancellationRequested) break;

                        using (StreamReader reader = new StreamReader(server, Encoding.UTF8))
                        {
                            string line = reader.ReadToEnd();
                            if (!string.IsNullOrEmpty(line))
                            {
                                _queue.Enqueue(line);
                            }
                        }
                    }
                    catch (OperationCanceledException)
                    {
                        break;
                    }
                    catch
                    {
                        if (!token.IsCancellationRequested)
                        {
                            Thread.Sleep(150);
                        }
                    }
                    finally
                    {
                        if (server != null)
                        {
                            try { server.Dispose(); } catch { }
                        }
                    }
                }
            });
        }

        public string TryDequeue()
        {
            string msg;
            if (_queue.TryDequeue(out msg)) return msg;
            return null;
        }

        public void Dispose()
        {
            if (_cts != null)
            {
                try { _cts.Cancel(); } catch { }
                try
                {
                    // Poke the waiting pipe server so it wakes and exits cleanly
                    using (NamedPipeClientStream poke = new NamedPipeClientStream(".", _pipeName, PipeDirection.Out))
                    {
                        poke.Connect(80);
                    }
                }
                catch { }
                try { _cts.Dispose(); } catch { }
                _cts = null;
            }
        }

        public static bool Send(string pipeName, string payload, int timeoutMs)
        {
            try
            {
                using (NamedPipeClientStream client = new NamedPipeClientStream(".", pipeName, PipeDirection.Out))
                {
                    client.Connect(timeoutMs);
                    byte[] bytes = Encoding.UTF8.GetBytes(payload ?? "");
                    client.Write(bytes, 0, bytes.Length);
                    client.Flush();
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }
    }
}
'@
    Add-Type -TypeDefinition $csharpCode -Language CSharp
}

# ==============================================================================
# 3. Constants, Emoji Helpers, Preferences & Utility Functions
# ==============================================================================
$script:MutexName = "Local\AntColonyFloatingHudV1"
$script:PipeName = "AntColonyFloatingHudPipe"
$script:PrefsPath = Join-Path ([Environment]::GetFolderPath("UserProfile")) ".gemini\antigravity\plugin_data\ant-colony\hud-prefs.json"
$script:CrashLogPath = Join-Path ([System.IO.Path]::GetTempPath()) "ant-colony-hud-crash.log"
$script:CrashLogMaxBytes = 131072

function Write-HudCrashLog {
    param(
        [string]$Context,
        $ExceptionOrMessage,
        [string]$Path = $script:CrashLogPath
    )
    try {
        $ts = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
        $detail = if ($ExceptionOrMessage -is [System.Exception]) {
            "$($ExceptionOrMessage.GetType().FullName): $($ExceptionOrMessage.Message)`r`n$($ExceptionOrMessage.StackTrace)"
        } else {
            [string]$ExceptionOrMessage
        }
        $entry = "[$ts] [$Context] pid=$PID $detail`r`n"
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        $existing = ""
        if (Test-Path -LiteralPath $Path) {
            $fi = Get-Item -LiteralPath $Path -ErrorAction SilentlyContinue
            if ($null -ne $fi -and $fi.Length -gt 0) {
                $existing = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
            }
        }
        $combined = $existing + $entry
        $bytes = $utf8NoBom.GetBytes($combined)
        if ($bytes.Length -gt $script:CrashLogMaxBytes) {
            $keepBytes = $script:CrashLogMaxBytes
            $startIdx = $bytes.Length - $keepBytes
            # Advance to next newline to keep log lines clean
            while ($startIdx -lt ($bytes.Length - 1) -and $bytes[$startIdx] -ne 10) {
                $startIdx++
            }
            if ($startIdx -lt ($bytes.Length - 1)) { $startIdx++ }
            $trimmedLen = $bytes.Length - $startIdx
            $trimmed = New-Object byte[] $trimmedLen
            [Array]::Copy($bytes, $startIdx, $trimmed, 0, $trimmedLen)
            [System.IO.File]::WriteAllBytes($Path, $trimmed)
        } else {
            [System.IO.File]::WriteAllBytes($Path, $bytes)
        }
    } catch { }
}

# Supplementary-plane emojis via ConvertFromUtf32 so encoding is 100% locale-proof
$script:EmojiRocket = [char]::ConvertFromUtf32(0x1F680)
$script:EmojiParty  = [char]::ConvertFromUtf32(0x1F389)
$script:EmojiCheck  = [char]0x2705
$script:EmojiCross  = [char]0x274C
$script:EmojiWarn   = ([char]0x26A0) + ([char]0xFE0F)
$script:EmojiBolt   = [char]0x26A1
$script:EmojiDone   = [char]0x2713

$script:SolidBrushCache = @{}
$script:LinearBrushCache = @{}
$script:PendingPrefsToSave = $null
$script:FlushPrefsAtUtc = [DateTime]::MinValue
$script:MainTimer = $null

function ConvertTo-Brush {
    param([string]$Hex)
    if ($script:SolidBrushCache.ContainsKey($Hex)) {
        return $script:SolidBrushCache[$Hex]
    }
    $color = [System.Windows.Media.ColorConverter]::ConvertFromString($Hex)
    $b = New-Object System.Windows.Media.SolidColorBrush($color)
    if ($b.CanFreeze) { $b.Freeze() }
    $script:SolidBrushCache[$Hex] = $b
    return $b
}

function New-LinearBrush {
    param(
        [string]$StartHex,
        [string]$EndHex,
        [double]$StartX = 0,
        [double]$StartY = 0,
        [double]$EndX = 1,
        [double]$EndY = 0
    )
    $cacheKey = "$StartHex|$EndHex|$StartX|$StartY|$EndX|$EndY"
    if ($script:LinearBrushCache.ContainsKey($cacheKey)) {
        return $script:LinearBrushCache[$cacheKey]
    }
    $c1 = [System.Windows.Media.ColorConverter]::ConvertFromString($StartHex)
    $c2 = [System.Windows.Media.ColorConverter]::ConvertFromString($EndHex)
    $b = New-Object System.Windows.Media.LinearGradientBrush($c1, $c2, (New-Object System.Windows.Point($StartX, $StartY)), (New-Object System.Windows.Point($EndX, $EndY)))
    if ($b.CanFreeze) { $b.Freeze() }
    $script:LinearBrushCache[$cacheKey] = $b
    return $b
}

function Get-PropValue {
    param($Obj, [string]$Name, $Default = $null)
    if ($null -eq $Obj) { return $Default }
    if ($Obj -is [System.Collections.IDictionary]) {
        if ($Obj.Contains($Name)) { return $Obj[$Name] }
        return $Default
    }
    $prop = $Obj.PSObject.Properties[$Name]
    if ($null -ne $prop) { return $prop.Value }
    return $Default
}

function Get-PropArray {
    param($Obj, [string]$Name)
    $val = Get-PropValue $Obj $Name $null
    if ($null -eq $val) { return ,@() }
    if ($val -is [System.Collections.IEnumerable] -and -not ($val -is [string])) {
        $list = New-Object System.Collections.ArrayList
        foreach ($item in $val) {
            if ($null -ne $item) { [void]$list.Add($item) }
        }
        return ,($list.ToArray())
    }
    return ,@($val)
}

function Get-SystemIsDarkTheme {
    try {
        $key = Get-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize" -Name "AppsUseLightTheme" -ErrorAction SilentlyContinue
        if ($null -ne $key -and $null -ne $key.AppsUseLightTheme) {
            return ([int]$key.AppsUseLightTheme -eq 0)
        }
    } catch { }
    return $false
}

function Get-DefaultPrefs {
    return [ordered]@{
        theme          = "auto"
        skin           = "frosted"
        danmakuMode    = "all"
        followMode     = "auto"
        lockedColonyId = ""
        pinned         = $false
        left           = $null
        top            = $null
    }
}

function Read-HudPrefs {
    param([string]$Path = $script:PrefsPath)
    $prefs = Get-DefaultPrefs
    try {
        if (Test-Path -LiteralPath $Path) {
            $raw = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
            if ($raw -and $raw.Trim()) {
                $parsed = $raw | ConvertFrom-Json
                $t = [string](Get-PropValue $parsed "theme" "auto")
                if ($t -in @("auto", "light", "dark")) { $prefs.theme = $t }
                $sk = [string](Get-PropValue $parsed "skin" "frosted")
                if ($sk -in $script:HudSkins) { $prefs.skin = $sk }
                $dm = [string](Get-PropValue $parsed "danmakuMode" "all")
                if ($dm -in @("all", "alerts", "off")) { $prefs.danmakuMode = $dm }
                $fm = [string](Get-PropValue $parsed "followMode" "auto")
                if ($fm -in @("auto", "locked")) { $prefs.followMode = $fm }
                $prefs.lockedColonyId = [string](Get-PropValue $parsed "lockedColonyId" "")
                $prefs.pinned = [bool](Get-PropValue $parsed "pinned" $false)
                $l = Get-PropValue $parsed "left" $null
                $tp = Get-PropValue $parsed "top" $null
                if ($null -ne $l -and $l -ne "") { $prefs.left = [double]$l }
                if ($null -ne $tp -and $tp -ne "") { $prefs.top = [double]$tp }
            }
        }
    } catch { }
    return $prefs
}

function Save-HudPrefs {
    param(
        $Prefs,
        [string]$Path = $script:PrefsPath,
        [switch]$Immediate
    )
    if ((-not $Immediate) -and (-not $PSBoundParameters.ContainsKey("Path")) -and ($null -ne $script:MainTimer) -and $script:MainTimer.IsEnabled) {
        $script:PendingPrefsToSave = $Prefs
        $script:FlushPrefsAtUtc = [DateTime]::UtcNow.AddMilliseconds(350)
        return
    }
    $script:PendingPrefsToSave = $null
    try {
        $dir = Split-Path -Parent $Path
        if ($dir -and -not (Test-Path -LiteralPath $dir)) {
            [void](New-Item -ItemType Directory -Path $dir -Force)
        }
        $json = $Prefs | ConvertTo-Json -Depth 4
        [System.IO.File]::WriteAllText($Path, $json, (New-Object System.Text.UTF8Encoding($false)))
    } catch { }
}

function Format-CompactTokens {
    param([double]$Tokens)
    if ($Tokens -lt 0) { $Tokens = 0 }
    if ($Tokens -ge 1000000) {
        return ("{0:0.00}M" -f ($Tokens / 1000000.0))
    }
    if ($Tokens -ge 10000) {
        return ("{0:0.#}k" -f ($Tokens / 1000.0))
    }
    if ($Tokens -ge 1000) {
        return ("{0:0.0}k" -f ($Tokens / 1000.0))
    }
    return ("{0:0}" -f [Math]::Round($Tokens))
}

function Format-DurationShort {
    param([double]$Seconds)
    $s = [int][Math]::Max(0, [Math]::Floor($Seconds))
    if ($s -lt 60) { return "${s}s" }
    $m = [int][Math]::Floor($s / 60)
    $rem = $s % 60
    if ($m -lt 60) { return "${m}m${rem}s" }
    $h = [int][Math]::Floor($m / 60)
    $remM = $m % 60
    return "${h}h${remM}m"
}

function Format-AntActivityDisplay {
    param(
        $Ant,
        [string]$NormState,
        [string]$TaskTitle,
        [double]$ServerTimeMs = 0
    )
    $display = $TaskTitle
    $tooltip = $TaskTitle
    if ($NormState -ne "working" -or $null -eq $Ant) {
        return [pscustomobject]@{ Display = $display; ToolTip = $tooltip; HasActivity = $false }
    }
    $actSummary = ([string](Get-PropValue $Ant "last_activity_summary" "")).Trim()
    $actAtRaw = Get-PropValue $Ant "last_activity_at" 0
    $actAtMs = 0.0
    if ($null -ne $actAtRaw -and $actAtRaw -ne "") {
        try { $actAtMs = [double]$actAtRaw } catch { $actAtMs = 0.0 }
    }
    $hbText = ""
    if ($actAtMs -gt 0) {
        $nowRefMs = if ($ServerTimeMs -gt 0) { $ServerTimeMs } else { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
        $hbSec = [int][Math]::Max(0, [Math]::Floor(($nowRefMs - $actAtMs) / 1000.0))
        $hbText = "最近心跳 ${hbSec}s 前"
    }
    if ($actSummary) {
        $display = "$($script:EmojiBolt) $actSummary"
        $tooltip = if ($hbText) { "$TaskTitle`r`n$($script:EmojiBolt) $actSummary ($hbText)" } else { "$TaskTitle`r`n$($script:EmojiBolt) $actSummary" }
        return [pscustomobject]@{ Display = $display; ToolTip = $tooltip; HasActivity = $true }
    }
    if ($hbText) {
        $tooltip = "$TaskTitle ($hbText)"
    }
    return [pscustomobject]@{ Display = $display; ToolTip = $tooltip; HasActivity = $false }
}

function Get-AntEngineKind {
    param($Ant)
    $eng = ([string](Get-PropValue $Ant "engine" "")).Trim().ToLowerInvariant()
    $mod = ([string](Get-PropValue $Ant "model" "")).Trim().ToLowerInvariant()
    if ($eng -eq "codex" -or $mod.StartsWith("gpt-")) { return "codex" }
    if ($eng -eq "dsh" -or $mod.Contains("deepseek")) { return "dsh" }
    return "native"
}

function Get-AntExpertTitle {
    param($Ant)
    $raw = ([string](Get-PropValue $Ant "expertTitle" "")).Trim()
    if (-not $raw) {
        $raw = ([string](Get-PropValue $Ant "expert_title" "")).Trim()
    }
    if ($raw) {
        $clean = ($raw -replace "[\x00-\x1f\x7f\r\n]+", " ").Trim()
        if ($clean.Length -gt 20) { return $clean.Substring(0, 20) }
        if ($clean) { return $clean }
    }
    $name = ([string](Get-PropValue $Ant "name" "")).Trim().ToLowerInvariant()
    $role = ([string](Get-PropValue $Ant "role" "")).Trim().ToLowerInvariant()
    if ($name -eq "coordinator" -or $role -eq "coordinator") { return "总控架构蚁后" }
    switch ($role) {
        "prompt-refiner" { return "需求梳理专家" }
        "architect"      { return "架构规划专家" }
        "coder-neon"     { return "原生全栈专家" }
        "coder-sol"      { return "核心编码专家" }
        "deep-solver"    { return "疑难攻坚专家" }
        "light-task"     { return "轻量快跑专家" }
        "vision-ui"      { return "视觉UI专家" }
        "verifier"       { return "独立终审专家" }
        "image-gen"      { return "视觉生图专家" }
        default          { return "协作专家" }
    }
}

function Get-ShortModelName {
    param([string]$Model, [string]$Engine = "")
    $m = ($Model + "").Trim()
    if (-not $m) {
        switch (($Engine + "").Trim().ToLowerInvariant()) {
            "codex" { return "Codex" }
            "dsh"   { return "DSH" }
            default { return "AG" }
        }
    }
    if ($m -match "^gpt-([0-9.]+)") { return "GPT-$($Matches[1])" }
    if ($m -match "^claude-([a-z]+)-([0-9]+)[.-]([0-9]+)") {
        $fam = $Matches[1].Substring(0,1).ToUpperInvariant() + $Matches[1].Substring(1)
        return "$fam $($Matches[2]).$($Matches[3])"
    }
    if ($m -match "^gemini-([0-9.]+)-([a-z]+)") {
        $tier = $Matches[2].Substring(0,1).ToUpperInvariant() + $Matches[2].Substring(1)
        return "Gemini $($Matches[1]) $tier"
    }
    if ($m -match "deepseek[-_]?([a-z0-9]+)") {
        $sub = $Matches[1].Substring(0,1).ToUpperInvariant() + $Matches[1].Substring(1)
        return "DSH $sub"
    }
    if ($m.Length -gt 16) { return $m.Substring(0, 15) + [char]0x2026 }
    return $m
}

function Get-TrimmedText {
    param([string]$Text, [int]$MaxLen = 24)
    $s = ($Text + "").Trim() -replace "\s+", " "
    if ($s.Length -le $MaxLen) { return $s }
    return $s.Substring(0, $MaxLen - 1).TrimEnd() + [char]0x2026
}

function Get-NormalizedTaskStatus {
    param([string]$Status)
    $st = ($Status + "").Trim().ToLowerInvariant()
    switch ($st) {
        "done"        { return "done" }
        "completed"   { return "done" }
        "working"     { return "working" }
        "in_progress" { return "working" }
        "running"     { return "working" }
        "error"       { return "error" }
        "failed"      { return "error" }
        "recovered"   { return "recovered" }
        "blocked"     { return "blocked" }
        default       { return "queued" }
    }
}

function Get-NormalizedAntState {
    param([string]$State)
    $st = ($State + "").Trim().ToLowerInvariant()
    switch ($st) {
        "working"     { return "working" }
        "running"     { return "working" }
        "in_progress" { return "working" }
        "done"        { return "done" }
        "completed"   { return "done" }
        "waiting"     { return "waiting" }
        "error"       { return "error" }
        "failed"      { return "error" }
        "queued"      { return "queued" }
        "killed"      { return "killed" }
        default       { return "idle" }
    }
}

function Compute-DefaultTopCenterAnchor {
    param(
        [double]$WorkLeft,
        [double]$WorkTop,
        [double]$WorkWidth,
        [double]$PillWidth = 262.0
    )
    return [pscustomobject]@{
        Left = [Math]::Round($WorkLeft + (($WorkWidth - $PillWidth) / 2.0), 1)
        Top  = [Math]::Round($WorkTop + 10.0, 1)
    }
}

function Compute-ClampedAnchor {
    param(
        [double]$Left,
        [double]$Top,
        [double]$WidgetWidth,
        [double]$WidgetHeight,
        [double]$WorkLeft,
        [double]$WorkTop,
        [double]$WorkRight,
        [double]$WorkBottom,
        [bool]$SnapEdges = $false
    )
    $margin = 10.0
    $snapDist = 16.0
    $minLeft = $WorkLeft + $margin
    $maxLeft = [Math]::Max($minLeft, $WorkRight - $WidgetWidth - $margin)
    $minTop = $WorkTop + $margin
    $maxTop = [Math]::Max($minTop, $WorkBottom - $WidgetHeight - $margin)

    $clampedLeft = [Math]::Min($maxLeft, [Math]::Max($minLeft, $Left))
    $clampedTop = [Math]::Min($maxTop, [Math]::Max($minTop, $Top))

    if ($SnapEdges) {
        if ([Math]::Abs($clampedLeft - $minLeft) -le $snapDist) { $clampedLeft = $minLeft }
        elseif ([Math]::Abs($maxLeft - $clampedLeft) -le $snapDist) { $clampedLeft = $maxLeft }

        if ([Math]::Abs($clampedTop - $minTop) -le $snapDist) { $clampedTop = $minTop }
        elseif ([Math]::Abs($maxTop - $clampedTop) -le $snapDist) { $clampedTop = $maxTop }
    }

    return [pscustomobject]@{
        Left         = [Math]::Round($clampedLeft, 1)
        Top          = [Math]::Round($clampedTop, 1)
        DanmakuBelow = (($clampedTop - $WorkTop) -lt 155.0)
    }
}

# ==============================================================================
# 4. Pure Danmaku Diff Engine (Testable in -SelfTest)
# ==============================================================================
function New-HudDiffTracker {
    return [pscustomobject]@{
        Initialized          = $false
        ColonyId             = ""
        AntsByName           = @{}
        TasksById            = @{}
        AllCompleted         = $false
        ConfigNotifiedIds    = @{}
        WorkingStartedAtUtc  = @{}
        RecentEventKeys      = @{}
    }
}

function Get-AntTaskTitle {
    param($AntName, $Tasks, $Fallback = "")
    if ($Tasks) {
        $active = $null
        $any = $null
        foreach ($t in $Tasks) {
            if ([string](Get-PropValue $t "assignee" "") -eq $AntName) {
                $st = Get-NormalizedTaskStatus ([string](Get-PropValue $t "status" ""))
                if ($st -eq "working" -or $st -eq "error") {
                    $active = $t
                    break
                }
                if ($null -eq $any) { $any = $t }
            }
        }
        $pick = if ($null -ne $active) { $active } else { $any }
        if ($null -ne $pick) {
            $title = [string](Get-PropValue $pick "title" "")
            if ($title.Trim()) { return $title.Trim() }
        }
    }
    if ($Fallback -and $Fallback.Trim()) { return $Fallback.Trim() }
    return "执行子任务"
}

function Get-ColonyTotalTokens {
    param($State)
    $ets = Get-PropValue $State "engineTokenStats" $null
    if ($null -ne $ets) {
        $tt = Get-PropValue $ets "totalTokens" $null
        if ($null -ne $tt -and [double]$tt -gt 0) { return [double]$tt }
        $sum = 0.0
        foreach ($k in @("native", "codex", "dsh")) {
            $sub = Get-PropValue $ets $k $null
            if ($null -ne $sub) {
                $val = Get-PropValue $sub "tokens" $null
                if ($null -eq $val) { $val = Get-PropValue $sub "colonyTokens" 0 }
                $sum += [double]$val
            }
        }
        if ($sum -gt 0) { return $sum }
    }
    $sumAnts = 0.0
    $ants = Get-PropValue $State "ants" @()
    if ($ants) {
        foreach ($a in $ants) {
            $sumAnts += [double](Get-PropValue $a "total_tokens" 0)
        }
    }
    return $sumAnts
}

function Invoke-HudDanmakuDiff {
    param(
        $Tracker,
        $State,
        [string]$DanmakuMode = "all",
        [DateTime]$NowUtc = [DateTime]::UtcNow
    )

    $events = New-Object System.Collections.ArrayList
    if ($null -eq $State) { return @() }

    $colony = Get-PropValue $State "colony" $null
    $colonyId = [string](Get-PropValue $State "followedColonyId" "")
    if (-not $colonyId -and $null -ne $colony) {
        $colonyId = [string](Get-PropValue $colony "id" "")
    }
    $ants = Get-PropArray $State "ants"
    $tasks = Get-PropArray $State "tasks"

    # Build current progress snapshot
    $progress = Get-PropValue $State "progress" $null
    $totalTasks = 0
    $completedTasks = 0
    if ($null -ne $progress) {
        $totalTasks = [int](Get-PropValue $progress "total" 0)
        $completedTasks = [int](Get-PropValue $progress "completed" 0)
    } else {
        $totalTasks = 0
        foreach ($t in $tasks) {
            $tst = Get-NormalizedTaskStatus ([string](Get-PropValue $t "status" ""))
            if ($tst -eq "recovered") { continue }
            $totalTasks++
            if ($tst -eq "done") {
                $completedTasks++
            }
        }
    }
    $isAllCompleted = ($totalTasks -gt 0 -and $completedTasks -ge $totalTasks)

    # Check config confirmation waiting state
    $configConfirmedVal = Get-PropValue $State "configConfirmed" $null
    if ($null -eq $configConfirmedVal -and $null -ne $colony) {
        $cc = Get-PropValue $colony "config_confirmed" $null
        if ($null -ne $cc) { $configConfirmedVal = ([int]$cc -ne 0) }
    }
    $isConfigPending = ($null -ne $colony -and $configConfirmedVal -eq $false)

    # Build current maps
    $currAnts = @{}
    foreach ($a in $ants) {
        $name = [string](Get-PropValue $a "name" "")
        if (-not $name -or $name -eq "coordinator") { continue }
        $st = Get-NormalizedAntState ([string](Get-PropValue $a "state" ""))
        $currAnts[$name] = [pscustomobject]@{
            name             = $name
            state            = $st
            engine           = Get-AntEngineKind $a
            model            = [string](Get-PropValue $a "model" "")
            role             = [string](Get-PropValue $a "role" "")
            last_duration_ms = [double](Get-PropValue $a "last_duration_ms" 0)
            last_error       = [string](Get-PropValue $a "last_error" "")
            updated_at       = [double](Get-PropValue $a "updated_at" 0)
        }
        if ($st -eq "working") {
            if (-not $Tracker.WorkingStartedAtUtc.ContainsKey($name)) {
                $Tracker.WorkingStartedAtUtc[$name] = $NowUtc
            }
        }
    }

    $currTasks = @{}
    foreach ($t in $tasks) {
        $tid = [string](Get-PropValue $t "task_id" "")
        if (-not $tid) { $tid = [string](Get-PropValue $t "id" "") }
        if (-not $tid) { continue }
        $currTasks[$tid] = [pscustomobject]@{
            task_id    = $tid
            title      = [string](Get-PropValue $t "title" "")
            assignee   = [string](Get-PropValue $t "assignee" "")
            status     = Get-NormalizedTaskStatus ([string](Get-PropValue $t "status" ""))
            created_at = [double](Get-PropValue $t "created_at" 0)
            updated_at = [double](Get-PropValue $t "updated_at" 0)
        }
    }

    # First snapshot or switched colony -> baseline silently (no stale history spam!)
    $switchedColony = ($Tracker.Initialized -and ($Tracker.ColonyId -ne $colonyId))
    if (-not $Tracker.Initialized -or $switchedColony) {
        $Tracker.Initialized = $true
        $Tracker.ColonyId = $colonyId
        $Tracker.AntsByName = $currAnts
        $Tracker.TasksById = $currTasks
        $Tracker.AllCompleted = $isAllCompleted
        if ($switchedColony) {
            $Tracker.WorkingStartedAtUtc = @{}
            foreach ($k in $currAnts.Keys) {
                if ($currAnts[$k].state -eq "working") {
                    $Tracker.WorkingStartedAtUtc[$k] = $NowUtc
                }
            }
            if ($isConfigPending -and $colonyId -and -not $Tracker.ConfigNotifiedIds.ContainsKey($colonyId)) {
                $Tracker.ConfigNotifiedIds[$colonyId] = $true
                if ($DanmakuMode -eq "all" -or $DanmakuMode -eq "alerts") {
                    [void]$events.Add([pscustomobject]@{
                        Kind       = "milestone"
                        Tone       = "warn"
                        Text       = "$($script:EmojiWarn) 新蚁群待确认角色配置"
                        TtlMs      = 6500
                        Clickable  = $true
                        TargetAnt  = ""
                    })
                }
            }
        }
        return @($events)
    }

    # Prune old dedup keys (> 3.5s)
    $staleKeys = @()
    foreach ($dk in $Tracker.RecentEventKeys.Keys) {
        if (($NowUtc - $Tracker.RecentEventKeys[$dk]).TotalSeconds -gt 3.5) {
            $staleKeys += $dk
        }
    }
    foreach ($dk in $staleKeys) { $Tracker.RecentEventKeys.Remove($dk) }

    $emittedThisTick = @{}
    $tryEmit = {
        param([string]$Kind, [string]$Tone, [string]$Text, [int]$TtlMs, [bool]$Clickable, [string]$TargetAnt, [string]$DedupKey)
        if ($DanmakuMode -eq "off") { return }
        if ($DanmakuMode -eq "alerts" -and ($Kind -notin @("error", "milestone"))) { return }
        if ($DedupKey) {
            if ($emittedThisTick.ContainsKey($DedupKey)) { return }
            if ($Tracker.RecentEventKeys.ContainsKey($DedupKey)) { return }
            $emittedThisTick[$DedupKey] = $true
            $Tracker.RecentEventKeys[$DedupKey] = $NowUtc
        }
        [void]$events.Add([pscustomobject]@{
            Kind      = $Kind
            Tone      = $Tone
            Text      = $Text
            TtlMs     = $TtlMs
            Clickable = $Clickable
            TargetAnt = $TargetAnt
        })
    }

    # 1. Diff Tasks first (most accurate task titles)
    $dispatchedAssignees = @{}
    $doneAssignees = @{}
    $errorAssignees = @{}

    foreach ($tid in $currTasks.Keys) {
        $ct = $currTasks[$tid]
        $prevT = if ($Tracker.TasksById.ContainsKey($tid)) { $Tracker.TasksById[$tid] } else { $null }
        $prevSt = if ($null -ne $prevT) { $prevT.status } else { "" }
        if ($ct.status -eq $prevSt) { continue }

        $assignee = $ct.assignee
        $antObj = if ($assignee -and $currAnts.ContainsKey($assignee)) { $currAnts[$assignee] } else { $null }
        $eng = if ($null -ne $antObj) { $antObj.engine } else { "native" }
        $shortModel = if ($null -ne $antObj) { Get-ShortModelName $antObj.model $eng } else { "" }
        $modelPart = if ($shortModel) { " ($shortModel)" } else { "" }
        $who = if ($assignee) { "@$assignee" } else { "工蚁" }
        $titleShort = Get-TrimmedText ($ct.title) 24

        if ($ct.status -eq "working") {
            if ($assignee) { $dispatchedAssignees[$assignee] = $true }
            & $tryEmit "dispatch" $eng "$($script:EmojiRocket) 派 ${who}${modelPart} 去 $titleShort" 4500 $false $assignee "dispatch:${assignee}:${tid}"
        }
        elseif ($ct.status -eq "done") {
            if ($assignee) { $doneAssignees[$assignee] = $true }
            $durSec = 0.0
            if ($null -ne $antObj -and $antObj.last_duration_ms -gt 0) {
                $durSec = $antObj.last_duration_ms / 1000.0
            } elseif ($assignee -and $Tracker.WorkingStartedAtUtc.ContainsKey($assignee)) {
                $durSec = ($NowUtc - $Tracker.WorkingStartedAtUtc[$assignee]).TotalSeconds
            } elseif ($ct.updated_at -gt $ct.created_at -and $ct.created_at -gt 0) {
                $durSec = ($ct.updated_at - $ct.created_at) / 1000.0
            }
            $durPart = if ($durSec -ge 1) { " · $(Format-DurationShort $durSec)" } else { "" }
            & $tryEmit "done" "done" "$($script:EmojiCheck) ${who}${modelPart} 完成了 ${titleShort}${durPart}" 4500 $false $assignee "done:${assignee}:${tid}"
        }
        elseif ($ct.status -eq "error") {
            if ($assignee) { $errorAssignees[$assignee] = $true }
            $errHint = if ($null -ne $antObj -and $antObj.last_error) { Get-TrimmedText $antObj.last_error 22 } else { $titleShort }
            & $tryEmit "error" "error" "$($script:EmojiCross) $who $errHint · 点击查看" 8000 $true $assignee "error:${assignee}:${tid}"
        }
    }

    # 2. Diff Ants (catches dispatches/completions/errors even without explicit task state change)
    foreach ($name in $currAnts.Keys) {
        $ca = $currAnts[$name]
        $prevA = if ($Tracker.AntsByName.ContainsKey($name)) { $Tracker.AntsByName[$name] } else { $null }
        $prevSt = if ($null -ne $prevA) { $prevA.state } else { "" }
        if ($ca.state -eq $prevSt) { continue }

        $shortModel = Get-ShortModelName $ca.model $ca.engine
        $taskTitle = Get-TrimmedText (Get-AntTaskTitle $name $tasks $ca.role) 24

        if ($ca.state -eq "working" -and -not $dispatchedAssignees.ContainsKey($name)) {
            & $tryEmit "dispatch" $ca.engine "$($script:EmojiRocket) 派 @$name ($shortModel) 去 $taskTitle" 4500 $false $name "dispatch:$name"
        }
        elseif (($ca.state -eq "done" -or $ca.state -eq "waiting") -and $prevSt -eq "working" -and -not $doneAssignees.ContainsKey($name)) {
            $durSec = 0.0
            if ($ca.last_duration_ms -gt 0) {
                $durSec = $ca.last_duration_ms / 1000.0
            } elseif ($Tracker.WorkingStartedAtUtc.ContainsKey($name)) {
                $durSec = ($NowUtc - $Tracker.WorkingStartedAtUtc[$name]).TotalSeconds
            }
            $durPart = if ($durSec -ge 1) { " · $(Format-DurationShort $durSec)" } else { "" }
            & $tryEmit "done" "done" "$($script:EmojiCheck) @$name ($shortModel) 完成了 ${taskTitle}${durPart}" 4500 $false $name "done:$name"
            $Tracker.WorkingStartedAtUtc.Remove($name)
        }
        elseif ($ca.state -eq "error" -and -not $errorAssignees.ContainsKey($name)) {
            $errText = if ($ca.last_error) { Get-TrimmedText $ca.last_error 22 } else { $taskTitle }
            & $tryEmit "error" "error" "$($script:EmojiCross) @$name $errText · 点击查看" 8000 $true $name "error:$name"
            $Tracker.WorkingStartedAtUtc.Remove($name)
        }
        elseif ($ca.state -ne "working") {
            $Tracker.WorkingStartedAtUtc.Remove($name)
        }
    }

    # 3. Colony Milestones
    if ($isAllCompleted -and -not $Tracker.AllCompleted) {
        $tok = Format-CompactTokens (Get-ColonyTotalTokens $State)
        & $tryEmit "milestone" "done" "$($script:EmojiParty) $completedTasks/$totalTasks 任务全部完成 · $tok tok" 7000 $false "" "milestone:done:$colonyId"
    }
    if ($isConfigPending -and $colonyId -and -not $Tracker.ConfigNotifiedIds.ContainsKey($colonyId)) {
        $Tracker.ConfigNotifiedIds[$colonyId] = $true
        & $tryEmit "milestone" "warn" "$($script:EmojiWarn) 新蚁群待确认角色配置" 7000 $true "" "milestone:cfg:$colonyId"
    }

    $Tracker.ColonyId = $colonyId
    $Tracker.AntsByName = $currAnts
    $Tracker.TasksById = $currTasks
    $Tracker.AllCompleted = $isAllCompleted

    return @($events)
}

# ==============================================================================
# 5. WPF XAML Definition (Transparent Borderless Click-Through Layered Window)
# ==============================================================================
$script:HudXaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="Ant Colony Floating HUD"
        Width="424"
        SizeToContent="Height"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ShowActivated="False"
        ResizeMode="NoResize"
        UseLayoutRounding="True"
        SnapsToDevicePixels="True"
        FontFamily="Segoe UI, Microsoft YaHei UI, Segoe UI Emoji">
    <Window.Resources>
        <Style x:Key="PillButtonStyle" TargetType="Button">
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="Button">
                        <Border x:Name="Bd"
                                Background="{TemplateBinding Background}"
                                BorderBrush="{TemplateBinding BorderBrush}"
                                BorderThickness="{TemplateBinding BorderThickness}"
                                CornerRadius="13"
                                Padding="{TemplateBinding Padding}">
                            <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
                        </Border>
                        <ControlTemplate.Triggers>
                            <Trigger Property="IsMouseOver" Value="True">
                                <Setter TargetName="Bd" Property="Opacity" Value="0.90"/>
                            </Trigger>
                            <Trigger Property="IsPressed" Value="True">
                                <Setter TargetName="Bd" Property="Opacity" Value="0.78"/>
                            </Trigger>
                        </ControlTemplate.Triggers>
                    </ControlTemplate>
                </Setter.Value>
            </Setter>
        </Style>

        <Style x:Key="CircleIconBtnStyle" TargetType="Button">
            <Setter Property="Width" Value="26"/>
            <Setter Property="Height" Value="26"/>
            <Setter Property="Cursor" Value="Hand"/>
            <Setter Property="FocusVisualStyle" Value="{x:Null}"/>
            <Setter Property="Template">
                <Setter.Value>
                    <ControlTemplate TargetType="Button">
                        <Border x:Name="Bd"
                                Background="{TemplateBinding Background}"
                                BorderBrush="{TemplateBinding BorderBrush}"
                                BorderThickness="1"
                                CornerRadius="13">
                            <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
                        </Border>
                        <ControlTemplate.Triggers>
                            <Trigger Property="IsMouseOver" Value="True">
                                <Setter TargetName="Bd" Property="Opacity" Value="0.86"/>
                            </Trigger>
                            <Trigger Property="IsPressed" Value="True">
                                <Setter TargetName="Bd" Property="Opacity" Value="0.72"/>
                            </Trigger>
                        </ControlTemplate.Triggers>
                    </ControlTemplate>
                </Setter.Value>
            </Setter>
        </Style>
    </Window.Resources>

    <!-- Root Grid has Background=Null so empty regions are 100% Win32 click-through -->
    <Grid x:Name="RootGrid" Background="{x:Null}">
        <Grid.RowDefinitions>
            <RowDefinition x:Name="TopDanmakuRow" Height="138"/>
            <RowDefinition Height="Auto"/>
            <RowDefinition x:Name="BottomDanmakuRow" Height="16"/>
        </Grid.RowDefinitions>

        <!-- TOP DANMAKU RIBBONS ZONE -->
        <StackPanel x:Name="TopDanmakuPanel"
                    Grid.Row="0"
                    Background="{x:Null}"
                    VerticalAlignment="Bottom"
                    Margin="14,0,14,8"/>

        <!-- MAIN WIDGET ZONE (COLLAPSED PILL OR EXPANDED CARD) -->
        <Grid x:Name="WidgetHost" Grid.Row="1" Background="{x:Null}" Margin="20,2,20,2">

            <!-- ================= COLLAPSED PILL (262x36 Dynamic Island) ================= -->
            <Border x:Name="PillBorder"
                    Width="262"
                    Height="36"
                    HorizontalAlignment="Center"
                    VerticalAlignment="Top"
                    Panel.ZIndex="1"
                    CornerRadius="18"
                    BorderThickness="1.2"
                    Cursor="SizeAll"
                    RenderTransformOrigin="0.5,0"
                    Visibility="Visible">
                <Border.RenderTransform>
                    <ScaleTransform x:Name="PillScaleTransform" ScaleX="1" ScaleY="1"/>
                </Border.RenderTransform>
                <Border.Effect>
                    <DropShadowEffect x:Name="PillShadow" Color="#0F172A" BlurRadius="16" ShadowDepth="4" Direction="270" Opacity="0.22"/>
                </Border.Effect>
                <Grid Margin="10,0,10,0">
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="Auto"/>
                        <ColumnDefinition Width="Auto"/>
                        <ColumnDefinition Width="Auto"/>
                        <ColumnDefinition Width="*"/>
                        <ColumnDefinition Width="Auto"/>
                        <ColumnDefinition Width="Auto"/>
                    </Grid.ColumnDefinitions>

                    <!-- Status Pulse Dot -->
                    <Ellipse x:Name="PillStatusDot"
                             Grid.Column="0"
                             Width="8.5" Height="8.5"
                             VerticalAlignment="Center"
                             Margin="0,0,6,0">
                        <Ellipse.Effect>
                            <DropShadowEffect x:Name="PillDotGlow" Color="#84CC16" BlurRadius="7" ShadowDepth="0" Opacity="0.85"/>
                        </Ellipse.Effect>
                    </Ellipse>

                    <!-- Completed/Total -->
                    <TextBlock x:Name="PillCountText"
                               Grid.Column="1"
                               Text="0/0"
                               FontSize="12.5"
                               FontWeight="Bold"
                               VerticalAlignment="Center"
                               Margin="0,0,5,0"/>

                    <!-- Percentage -->
                    <TextBlock x:Name="PillPctText"
                               Grid.Column="2"
                               Text="0%"
                               FontSize="11"
                               FontWeight="SemiBold"
                               VerticalAlignment="Center"
                               Margin="0,0,7,0"/>

                    <!-- Progress Bar + Tick Marks -->
                    <StackPanel Grid.Column="3" VerticalAlignment="Center" Margin="0,2,7,0">
                        <Grid Height="6">
                            <Border x:Name="PillBarTrack" CornerRadius="3" Height="6"/>
                            <Border x:Name="PillBarFill" CornerRadius="3" Height="6" HorizontalAlignment="Left" Width="0">
                                <Border.Effect>
                                    <DropShadowEffect x:Name="PillBarGlow" Color="#84CC16" BlurRadius="5" ShadowDepth="0" Opacity="0.45"/>
                                </Border.Effect>
                            </Border>
                        </Grid>
                        <UniformGrid x:Name="PillTicksGrid" Rows="1" Columns="5" Margin="2,1.5,2,0" Height="3.5"/>
                    </StackPanel>

                    <!-- Vertical Divider -->
                    <Rectangle x:Name="PillDivider"
                               Grid.Column="4"
                               Width="1" Height="14"
                               VerticalAlignment="Center"
                               Margin="0,0,7,0"/>

                    <!-- Compact Active Status Badge -->
                    <StackPanel Grid.Column="5" Orientation="Horizontal" VerticalAlignment="Center">
                        <TextBlock x:Name="PillStatusIcon" Text="" FontSize="11" VerticalAlignment="Center" Margin="0,0,2,0"/>
                        <TextBlock x:Name="PillStatusText" Text="待机" FontSize="11" FontWeight="SemiBold" VerticalAlignment="Center"/>
                    </StackPanel>
                </Grid>
            </Border>

            <!-- ================= EXPANDED FLOATING CARD (384px) ================= -->
            <Border x:Name="ExpandedCardBorder"
                    Width="384"
                    HorizontalAlignment="Center"
                    VerticalAlignment="Top"
                    Panel.ZIndex="2"
                    CornerRadius="20"
                    BorderThickness="1.2"
                    Padding="13,12,13,11"
                    Visibility="Collapsed"
                    RenderTransformOrigin="0.5,0">
                <Border.RenderTransform>
                    <TransformGroup>
                        <ScaleTransform x:Name="CardScaleTransform" ScaleX="1" ScaleY="1"/>
                        <TranslateTransform x:Name="CardTranslateTransform" X="0" Y="0"/>
                    </TransformGroup>
                </Border.RenderTransform>
                <Border.Effect>
                    <DropShadowEffect x:Name="CardShadow" Color="#0F172A" BlurRadius="22" ShadowDepth="6" Direction="270" Opacity="0.28"/>
                </Border.Effect>

                <StackPanel>
                    <!-- TOP TOOLBAR (Draggable Header Area) -->
                    <Grid x:Name="CardHeaderGrid" Background="Transparent" Cursor="SizeAll" Margin="0,0,0,10">
                        <Grid.ColumnDefinitions>
                            <ColumnDefinition Width="Auto"/>
                            <ColumnDefinition Width="Auto"/>
                            <ColumnDefinition Width="*"/>
                            <ColumnDefinition Width="Auto"/>
                        </Grid.ColumnDefinitions>

                        <!-- [自动跟随] Toggle Pill -->
                        <Button x:Name="BtnFollow"
                                Grid.Column="0"
                                Style="{StaticResource PillButtonStyle}"
                                Height="26"
                                Padding="11,0"
                                BorderThickness="1"
                                Margin="0,0,6,0"
                                ToolTip="自动跟随最新活跃蚁群 / 点击切换锁定">
                            <TextBlock x:Name="BtnFollowText" Text="自动跟随" FontSize="11.5" FontWeight="Bold"/>
                        </Button>

                        <!-- [弹幕: 开] Toggle Pill -->
                        <Button x:Name="BtnDanmaku"
                                Grid.Column="1"
                                Style="{StaticResource PillButtonStyle}"
                                Height="26"
                                Padding="10,0"
                                BorderThickness="1"
                                ToolTip="切换弹幕模式：开 / 仅异常 / 关">
                            <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                                <TextBlock x:Name="BtnDanmakuText" Text="弹幕: 开" FontSize="11.5" FontWeight="SemiBold"/>
                                <Ellipse x:Name="BtnDanmakuDot" Width="6" Height="6" Margin="5,0,0,0" VerticalAlignment="Center"/>
                            </StackPanel>
                        </Button>

                        <!-- Right Icon Buttons -->
                        <StackPanel Grid.Column="3" Orientation="Horizontal" VerticalAlignment="Center">
                            <!-- Pin -->
                            <Button x:Name="BtnPin" Style="{StaticResource CircleIconBtnStyle}" Margin="0,0,4,0" ToolTip="锁定常展 (防止鼠标移开自动收起)">
                                <Path x:Name="IconPin" Data="M16,12V4H17V2H7V4H8V12L6,14V16H11.2V22H12.8V16H18V14L16,12Z"
                                      Stretch="Uniform" Width="11.5" Height="11.5"/>
                            </Button>
                            <!-- Skin Switcher -->
                            <Button x:Name="BtnSkin" Style="{StaticResource CircleIconBtnStyle}" Margin="0,0,4,0" ToolTip="切换皮肤：毛玻璃 / 手账 / 荧光">
                                <Path x:Name="IconSkin" Data="M12,3A9,9 0 0,0 3,12A9,9 0 0,0 12,21A1.5,1.5 0 0,0 13.5,19.5C13.5,19.11 13.35,18.76 13.11,18.5C12.88,18.23 12.73,17.88 12.73,17.5A1.5,1.5 0 0,1 14.23,16H16A5,5 0 0,0 21,11C21,6.58 16.97,3 12,3M6.5,12A1.5,1.5 0 0,1 5,10.5A1.5,1.5 0 0,1 6.5,9A1.5,1.5 0 0,1 8,10.5A1.5,1.5 0 0,1 6.5,12M9.5,8A1.5,1.5 0 0,1 8,6.5A1.5,1.5 0 0,1 9.5,5A1.5,1.5 0 0,1 11,6.5A1.5,1.5 0 0,1 9.5,8M14.5,8A1.5,1.5 0 0,1 13,6.5A1.5,1.5 0 0,1 14.5,5A1.5,1.5 0 0,1 16,6.5A1.5,1.5 0 0,1 14.5,8M17.5,12A1.5,1.5 0 0,1 16,10.5A1.5,1.5 0 0,1 17.5,9A1.5,1.5 0 0,1 19,10.5A1.5,1.5 0 0,1 17.5,12Z"
                                      Stretch="Uniform" Width="12" Height="12"/>
                            </Button>
                            <!-- Theme -->
                            <Button x:Name="BtnTheme" Style="{StaticResource CircleIconBtnStyle}" Margin="0,0,4,0" ToolTip="切换明暗主题">
                                <Path x:Name="IconTheme" Data="M12,2A10,10 0 1,0 22,12A10,10 0 0,0 12,2M12,4A8,8 0 0,1 12,20V4Z"
                                      Stretch="Uniform" Width="11.5" Height="11.5"/>
                            </Button>
                            <!-- Open Main Board -->
                            <Button x:Name="BtnOpenBoard" Style="{StaticResource CircleIconBtnStyle}" Margin="0,0,4,0" ToolTip="打开完整蚁群看板">
                                <Path x:Name="IconOpenBoard" Data="M4,4H10V10H4V4M14,4H20V10H14V4M4,14H10V20H4V14M14,14H20V20H14V14Z"
                                      Stretch="Uniform" Width="11" Height="11"/>
                            </Button>
                            <!-- Refresh -->
                            <Button x:Name="BtnRefresh" Style="{StaticResource CircleIconBtnStyle}" Margin="0,0,4,0" ToolTip="立即刷新数据">
                                <Path x:Name="IconRefresh" Data="M17.65,6.35A7.958,7.958 0 0,0 12,4A8,8 0 0,0 4,12A8,8 0 0,0 12,20C15.73,20 18.84,17.45 19.73,14H17.65C16.83,16.33 14.61,18 12,18A6,6 0 0,1 6,12A6,6 0 0,1 12,6C13.66,6 15.14,6.69 16.22,7.78L13,11H20V4L17.65,6.35Z"
                                      Stretch="Uniform" Width="11.5" Height="11.5"/>
                            </Button>
                            <!-- Close -->
                            <Button x:Name="BtnClose" Style="{StaticResource CircleIconBtnStyle}" ToolTip="关闭桌面悬浮小窗">
                                <Path x:Name="IconClose" Data="M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z"
                                      Stretch="Uniform" Width="10" Height="10"/>
                            </Button>
                        </StackPanel>
                    </Grid>

                    <!-- COLONY GOAL INNER BOX -->
                    <Border x:Name="GoalCardBorder"
                            CornerRadius="14"
                            BorderThickness="1"
                            Padding="12,10,12,9"
                            Margin="0,0,0,10">
                        <Border.Effect>
                            <DropShadowEffect x:Name="GoalCardShadow" Color="#0F172A" BlurRadius="10" ShadowDepth="2" Direction="270" Opacity="0.08"/>
                        </Border.Effect>
                        <StackPanel>
                            <Grid Margin="0,0,0,8">
                                <Grid.ColumnDefinitions>
                                    <ColumnDefinition Width="*"/>
                                    <ColumnDefinition Width="Auto"/>
                                </Grid.ColumnDefinitions>

                                <StackPanel Grid.Column="0">
                                    <TextBlock x:Name="GoalCaptionText" Text="COLONY GOAL" FontSize="9.5" FontWeight="Bold" Margin="0,0,0,1"/>
                                    <TextBlock x:Name="GoalTasksText" Text="0 / 0 tasks" FontSize="16.5" FontWeight="Bold"/>
                                </StackPanel>

                                <StackPanel Grid.Column="1" Orientation="Horizontal" VerticalAlignment="Center">
                                    <Border x:Name="GoalPctPill" CornerRadius="10" Padding="8,3" Margin="0,0,6,0">
                                        <TextBlock x:Name="GoalPctText" Text="0%" FontSize="11.5" FontWeight="Bold"/>
                                    </Border>
                                    <Border x:Name="GoalStatusPill" CornerRadius="10" BorderThickness="1" Padding="9,3">
                                        <TextBlock x:Name="GoalStatusText" Text="待机" FontSize="11.5" FontWeight="SemiBold"/>
                                    </Border>
                                </StackPanel>
                            </Grid>

                            <!-- Goal Progress Bar + Tick Marks -->
                            <Grid Height="8" Margin="0,0,0,3">
                                <Border x:Name="GoalBarTrack" CornerRadius="4" Height="8"/>
                                <Border x:Name="GoalBarFill" CornerRadius="4" Height="8" HorizontalAlignment="Left" Width="0">
                                    <Border.Effect>
                                        <DropShadowEffect x:Name="GoalBarGlow" Color="#84CC16" BlurRadius="8" ShadowDepth="0" Opacity="0.45"/>
                                    </Border.Effect>
                                </Border>
                            </Grid>
                            <UniformGrid x:Name="GoalTicksGrid" Rows="1" Columns="10" Margin="6,0,6,7" Height="4"/>

                            <!-- Clickable Follow Target Row -->
                            <Border x:Name="FollowRowBorder" Background="Transparent" CornerRadius="6" Padding="2,2,4,2" Cursor="Hand" ToolTip="点击选择或切换锁定的蚁群">
                                <Grid>
                                    <Grid.ColumnDefinitions>
                                        <ColumnDefinition Width="*"/>
                                        <ColumnDefinition Width="Auto"/>
                                    </Grid.ColumnDefinitions>
                                    <TextBlock x:Name="FollowTitleText"
                                               Grid.Column="0"
                                               Text="跟随: 等待蚁群连接..."
                                               FontSize="11.5"
                                               TextTrimming="CharacterEllipsis"/>
                                    <TextBlock x:Name="FollowChevronText"
                                               Grid.Column="1"
                                               Text="▾"
                                               FontSize="11"
                                               Margin="6,0,0,0"/>
                                </Grid>
                            </Border>

                            <!-- Inline Colony Picker Dropdown -->
                            <Border x:Name="ColonyPickerBorder"
                                    Visibility="Collapsed"
                                    CornerRadius="10"
                                    BorderThickness="1"
                                    Margin="0,6,0,0"
                                    Padding="4">
                                <ScrollViewer MaxHeight="140" VerticalScrollBarVisibility="Auto">
                                    <StackPanel x:Name="ColonyPickerList"/>
                                </ScrollViewer>
                            </Border>
                        </StackPanel>
                    </Border>

                    <!-- WORKING ANTS LIST -->
                    <Grid Margin="2,0,2,6">
                        <Grid.ColumnDefinitions>
                            <ColumnDefinition Width="*"/>
                            <ColumnDefinition Width="Auto"/>
                        </Grid.ColumnDefinitions>
                        <TextBlock x:Name="AntsSectionHeader" Grid.Column="0" Text="正在工作的工蚁 · 0 活跃" FontSize="12" FontWeight="SemiBold"/>
                        <TextBlock x:Name="ConnectionHintText" Grid.Column="1" Text="" FontSize="10.5"/>
                    </Grid>

                    <ScrollViewer MaxHeight="164" VerticalScrollBarVisibility="Auto" HorizontalScrollBarVisibility="Disabled" Margin="0,0,0,8">
                        <StackPanel x:Name="AntsListPanel"/>
                    </ScrollViewer>

                    <!-- COMPACT 3-ENGINE FOOTER -->
                    <Border x:Name="FooterDivider" Height="1" Margin="0,0,0,8"/>
                    <Grid Margin="2,0,2,0">
                        <Grid.ColumnDefinitions>
                            <ColumnDefinition Width="*"/>
                            <ColumnDefinition Width="Auto"/>
                        </Grid.ColumnDefinitions>

                        <StackPanel Grid.Column="0" Orientation="Horizontal" VerticalAlignment="Center">
                            <Ellipse x:Name="FooterAgDot" Width="7" Height="7" VerticalAlignment="Center" Margin="0,0,4,0"/>
                            <TextBlock x:Name="FooterAgText" Text="AG --" FontSize="11" FontWeight="SemiBold" VerticalAlignment="Center" Margin="0,0,9,0"/>

                            <Ellipse x:Name="FooterCodexDot" Width="7" Height="7" VerticalAlignment="Center" Margin="0,0,4,0"/>
                            <TextBlock x:Name="FooterCodexText" Text="Codex --" FontSize="11" FontWeight="SemiBold" VerticalAlignment="Center" Margin="0,0,9,0"/>

                            <Ellipse x:Name="FooterDshDot" Width="7" Height="7" VerticalAlignment="Center" Margin="0,0,4,0"/>
                            <TextBlock x:Name="FooterDshText" Text="DSH 0" FontSize="11" FontWeight="SemiBold" VerticalAlignment="Center"/>
                        </StackPanel>

                        <TextBlock x:Name="FooterTotalTokText" Grid.Column="1" Text="0 tok" FontSize="11" FontWeight="SemiBold" VerticalAlignment="Center"/>
                    </Grid>
                </StackPanel>
            </Border>
        </Grid>

        <!-- BOTTOM DANMAKU RIBBONS ZONE (Used when pill is near top of screen) -->
        <StackPanel x:Name="BottomDanmakuPanel"
                    Grid.Row="2"
                    Background="{x:Null}"
                    VerticalAlignment="Top"
                    Margin="14,8,14,0"/>
    </Grid>
</Window>
'@

# ==============================================================================
# 6. Theme & Skin Palettes (9 skins x Light | Dark = 18 palettes)
# ==============================================================================

function New-HudSkinPalette {
    param([bool]$IsDark, [string]$Skin)

    switch ($Skin) {
        "lumina" {
            $geometry = @{
                BorderThickness = 1.0; GoalBorderThickness = 1.0
                PillRadius = 18.0; CardRadius = 22.0; InnerRadius = 16.0
                ControlRadius = 12.0; DanmakuRadius = 18.0
                ShadowBlur = 18.0; CardShadowBlur = 26.0
                ShadowDepth = 4.0; CardShadowDepth = 6.0
                ShadowOpacity = $(if ($IsDark) { 0.56 } else { 0.18 })
                GoalShadowOpacity = $(if ($IsDark) { 0.22 } else { 0.08 })
            }
            $colors = if ($IsDark) {
                @{
                    Base = "#0A0812"; Rim = "#1A132B"; Inner = "#1C152C"; Surface = "#281E3D"; Hover = "#352850"
                    Line = "#5E4B6B"; Strong = "#B8955A"; Shadow = "#04020A"
                    Fg = "#FAF5FF"; Secondary = "#DFD2EC"; Muted = "#A998BA"; Faint = "#7E6D90"
                    Accent = "#F3C978"; AccentInk = "#16101F"; Detail = "#D896FF"; Energy = "#F3C978"
                    Native = "#D896FF"; Done = "#5EEAD4"; Dsh = "#93C5FD"
                    Warn = "#F3C978"; WarnEdge = "#F3C978"; Error = "#FDA4AF"; ErrorBg = "#341B2B"
                }
            } else {
                @{
                    Base = "#FAF7F2"; Rim = "#FFFFFF"; Inner = "#FFFFFF"; Surface = "#F2EAE5"; Hover = "#E9DCD5"
                    Line = "#C8AFBE"; Strong = "#B4866F"; Shadow = "#4A3142"
                    Fg = "#231926"; Secondary = "#46354B"; Muted = "#6E5A73"; Faint = "#8C7891"
                    Accent = "#8B44B8"; AccentInk = "#FFFFFF"; Detail = "#C06C84"; Energy = "#9D4EDD"
                    Native = "#7E22CE"; Done = "#0F766E"; Dsh = "#2563EB"
                    Warn = "#A16207"; WarnEdge = "#C08457"; Error = "#BE123C"; ErrorBg = "#FCE7EE"
                }
            }
        }
        "aegis" {
            $geometry = @{
                BorderThickness = 1.2; GoalBorderThickness = 1.0
                PillRadius = 4.0; CardRadius = 6.0; InnerRadius = 4.0
                ControlRadius = 4.0; DanmakuRadius = 4.0
                ShadowBlur = 14.0; CardShadowBlur = 24.0
                ShadowDepth = 4.0; CardShadowDepth = 6.0
                ShadowOpacity = $(if ($IsDark) { 0.58 } else { 0.20 })
                GoalShadowOpacity = $(if ($IsDark) { 0.20 } else { 0.08 })
            }
            $colors = if ($IsDark) {
                @{
                    Base = "#050911"; Rim = "#0C1729"; Inner = "#0C1729"; Surface = "#122138"; Hover = "#192D4A"
                    Line = "#155E75"; Strong = "#00E5FF"; Shadow = "#00050E"
                    Fg = "#E8F4FF"; Secondary = "#B8D4EE"; Muted = "#7B9BB8"; Faint = "#557491"
                    Accent = "#00E5FF"; AccentInk = "#031018"; Detail = "#0284C7"; Energy = "#00E5FF"
                    Native = "#C4B5FD"; Done = "#34D399"; Dsh = "#00E5FF"
                    Warn = "#FBBF24"; WarnEdge = "#FBBF24"; Error = "#FB7185"; ErrorBg = "#2E1522"
                }
            } else {
                @{
                    Base = "#EEF3F8"; Rim = "#F8FBFF"; Inner = "#FCFEFF"; Surface = "#DCE7F3"; Hover = "#CEDDED"
                    Line = "#7DD3FC"; Strong = "#0284C7"; Shadow = "#0B1626"
                    Fg = "#0B1626"; Secondary = "#243852"; Muted = "#4B627E"; Faint = "#6B829E"
                    Accent = "#0284C7"; AccentInk = "#FFFFFF"; Detail = "#0369A1"; Energy = "#00B4D8"
                    Native = "#6D28D9"; Done = "#047857"; Dsh = "#0369A1"
                    Warn = "#B45309"; WarnEdge = "#D97706"; Error = "#BE123C"; ErrorBg = "#FEE2E2"
                }
            }
        }
        "mochi" {
            $geometry = @{
                BorderThickness = 2.2; GoalBorderThickness = 2.0
                PillRadius = 18.0; CardRadius = 24.0; InnerRadius = 16.0
                ControlRadius = 13.0; DanmakuRadius = 16.0
                ShadowBlur = 0.0; CardShadowBlur = 0.0
                ShadowDepth = 4.0; CardShadowDepth = 4.0
                ShadowOpacity = 0.95
                GoalShadowOpacity = 0.0
            }
            $colors = if ($IsDark) {
                @{
                    Base = "#1B1424"; Rim = "#251C32"; Inner = "#2F243F"; Surface = "#392B4C"; Hover = "#46355C"
                    Line = "#9D7AA0"; Strong = "#B794BA"; Shadow = "#0E0914"
                    Fg = "#FFF5FA"; Secondary = "#F0D9E8"; Muted = "#C7A9C4"; Faint = "#9D7AA0"
                    Accent = "#FF85B3"; AccentInk = "#1B1424"; Detail = "#FF85B3"; Energy = "#FFD082"
                    Native = "#E9A8FF"; Done = "#6EE7B7"; Dsh = "#7DD3FC"
                    Warn = "#FCD34D"; WarnEdge = "#FCD34D"; Error = "#FDA4AF"; ErrorBg = "#3B1E2E"
                }
            } else {
                @{
                    Base = "#FFF9F2"; Rim = "#FFFDF9"; Inner = "#FFFFFF"; Surface = "#FCEEE6"; Hover = "#F9DFD2"
                    Line = "#5C3D2E"; Strong = "#5C3D2E"; Shadow = "#5C3D2E"
                    Fg = "#3E2723"; Secondary = "#5C3D2E"; Muted = "#7D5A4B"; Faint = "#9C7A6B"
                    Accent = "#E11D74"; AccentInk = "#FFFFFF"; Detail = "#FF6B9D"; Energy = "#FFB36B"
                    Native = "#7E22CE"; Done = "#15803D"; Dsh = "#0369A1"
                    Warn = "#B45309"; WarnEdge = "#D97706"; Error = "#BE123C"; ErrorBg = "#FFE4E6"
                }
            }
        }
        "tokusatsu" {
            $geometry = @{
                BorderThickness = 1.5; GoalBorderThickness = 1.0
                PillRadius = 9.0; CardRadius = 12.0; InnerRadius = 8.0
                ControlRadius = 6.0; DanmakuRadius = 8.0
                ShadowBlur = 12.0; CardShadowBlur = 20.0
                ShadowDepth = 4.0; CardShadowDepth = 6.0
                ShadowOpacity = $(if ($IsDark) { 0.52 } else { 0.22 })
                GoalShadowOpacity = $(if ($IsDark) { 0.18 } else { 0.09 })
            }
            $colors = if ($IsDark) {
                @{
                    Base = "#0B1224"; Rim = "#16223C"; Inner = "#121E35"; Surface = "#1B2D4A"; Hover = "#253A58"
                    Line = "#556B89"; Strong = "#7A91AE"; Shadow = "#030817"
                    Fg = "#F4F7FC"; Secondary = "#CBDAEE"; Muted = "#A7BDD9"; Faint = "#A0B6D2"
                    Accent = "#38BDF8"; AccentInk = "#0B1224"; Detail = "#EF4444"; Energy = "#38BDF8"
                    Native = "#CAA8FF"; Done = "#6EE7B7"; Dsh = "#7DD3FC"
                    Warn = "#FCD34D"; WarnEdge = "#FCD34D"; Error = "#FF9191"; ErrorBg = "#351D2C"
                }
            } else {
                @{
                    Base = "#F4F7FC"; Rim = "#FFFFFF"; Inner = "#FFFFFF"; Surface = "#E5EDF6"; Hover = "#DCE7F4"
                    Line = "#94A3B8"; Strong = "#64748B"; Shadow = "#233F60"
                    Fg = "#17243A"; Secondary = "#324863"; Muted = "#455B73"; Faint = "#4E6178"
                    Accent = "#B91C1C"; AccentInk = "#FFFFFF"; Detail = "#DC2626"; Energy = "#0284C7"
                    Native = "#6D28A7"; Done = "#146449"; Dsh = "#075985"
                    Warn = "#854D0E"; WarnEdge = "#D97706"; Error = "#A61B1B"; ErrorBg = "#FCE8EA"
                }
            }
        }
        "meadow" {
            $geometry = @{
                BorderThickness = 2.0; GoalBorderThickness = 2.0
                PillRadius = 18.0; CardRadius = 25.0; InnerRadius = 17.0
                ControlRadius = 12.0; DanmakuRadius = 16.0
                ShadowBlur = 0.0; CardShadowBlur = 0.0
                ShadowDepth = 3.0; CardShadowDepth = 4.0
                ShadowOpacity = 0.95
                GoalShadowOpacity = 0.0
            }
            $colors = if ($IsDark) {
                @{
                    Base = "#16221C"; Rim = "#16221C"; Inner = "#1D3025"; Surface = "#26392D"; Hover = "#304537"
                    Line = "#A96827"; Strong = "#D97706"; Shadow = "#0A110D"
                    Fg = "#FFF8E2"; Secondary = "#F1DEB9"; Muted = "#D3C3A3"; Faint = "#C9B996"
                    Accent = "#4ADE80"; AccentInk = "#16221C"; Detail = "#4ADE80"; Energy = "#FBBF24"
                    Native = "#E0B9F7"; Done = "#86EFAC"; Dsh = "#8DDAFB"
                    Warn = "#FBBF24"; WarnEdge = "#FBBF24"; Error = "#FFAAA2"; ErrorBg = "#382922"
                }
            } else {
                @{
                    Base = "#FFFDF2"; Rim = "#FFFDF2"; Inner = "#FFFFFA"; Surface = "#F4ECD6"; Hover = "#EDE1C5"
                    Line = "#4A321F"; Strong = "#4A321F"; Shadow = "#4A321F"
                    Fg = "#362515"; Secondary = "#4A321F"; Muted = "#62472F"; Faint = "#684E37"
                    Accent = "#166534"; AccentInk = "#FFFFFF"; Detail = "#16A34A"; Energy = "#0EA5E9"
                    Native = "#6D358A"; Done = "#166534"; Dsh = "#0C5682"
                    Warn = "#814A0C"; WarnEdge = "#EAB308"; Error = "#A62B20"; ErrorBg = "#FDE9E1"
                }
            }
        }
        "avengers" {
            $geometry = @{
                BorderThickness = 1.0; GoalBorderThickness = 1.0
                PillRadius = 4.0; CardRadius = 6.0; InnerRadius = 5.0
                ControlRadius = 4.0; DanmakuRadius = 4.0
                ShadowBlur = 13.0; CardShadowBlur = 22.0
                ShadowDepth = 4.0; CardShadowDepth = 6.0
                ShadowOpacity = $(if ($IsDark) { 0.52 } else { 0.22 })
                GoalShadowOpacity = $(if ($IsDark) { 0.18 } else { 0.09 })
            }
            $colors = if ($IsDark) {
                @{
                    Base = "#0A1120"; Rim = "#12223B"; Inner = "#101C30"; Surface = "#17283F"; Hover = "#203550"
                    Line = "#A98941"; Strong = "#E5B84B"; Shadow = "#030713"
                    Fg = "#EEF6FF"; Secondary = "#C8DBEF"; Muted = "#A7BDD7"; Faint = "#9EBCD5"
                    Accent = "#38BDF8"; AccentInk = "#0A1120"; Detail = "#F43F5E"; Energy = "#38BDF8"
                    Native = "#C6AEFF"; Done = "#6EE7B7"; Dsh = "#7DD3FC"
                    Warn = "#E5B84B"; WarnEdge = "#E5B84B"; Error = "#FF8EAA"; ErrorBg = "#331C33"
                }
            } else {
                @{
                    Base = "#F1F6FD"; Rim = "#FBFDFF"; Inner = "#FBFDFF"; Surface = "#E4EDF8"; Hover = "#DCE8F5"
                    Line = "#B48422"; Strong = "#B48422"; Shadow = "#253D5E"
                    Fg = "#0D192B"; Secondary = "#293E57"; Muted = "#455A73"; Faint = "#4E6178"
                    Accent = "#075985"; AccentInk = "#FFFFFF"; Detail = "#B48422"; Energy = "#0284C7"
                    Native = "#63418C"; Done = "#146449"; Dsh = "#075985"
                    Warn = "#79510D"; WarnEdge = "#B48422"; Error = "#A51D3E"; ErrorBg = "#FBE7EE"
                }
            }
        }
    }

    $brush = @{}
    foreach ($key in $colors.Keys) {
        if ($key -notin @("Rim", "Base", "Shadow", "Detail")) {
            $brush[$key] = ConvertTo-Brush $colors[$key]
        }
    }
    $panel = New-LinearBrush $colors.Rim $colors.Base 0 0 0 1

    return $geometry + @{
        IsDark               = $IsDark
        Skin                 = $Skin
        ShadowColor          = $colors.Shadow
        PillBg               = $panel
        PillBorder           = $brush.Strong
        CardBg               = $panel
        CardBorder           = $brush.Strong
        GoalBg               = $brush.Inner
        GoalBorder           = $brush.Line
        PickerBg             = $panel
        PickerBorder         = $brush.Strong
        PickerItemHover      = $brush.Hover
        TextPrimary          = $brush.Fg
        TextSecondary        = $brush.Secondary
        TextMuted            = $brush.Muted
        Divider              = $brush.Line
        TrackBg              = $brush.Hover
        BarFill              = (New-LinearBrush $colors.Detail $colors.Energy)
        TickFilled           = $brush.Accent
        TickEmpty            = $brush.Line
        FollowOnBg           = $brush.Accent
        FollowOnBorder       = $brush.Accent
        FollowOnFg           = $brush.AccentInk
        FollowOffBg          = $brush.Surface
        FollowOffBorder      = $brush.Line
        FollowOffFg          = $brush.Secondary
        DanmakuBtnBg         = $brush.Surface
        DanmakuBtnBorder     = $brush.Line
        DanmakuBtnFg         = $brush.Fg
        IconBtnBg            = $brush.Inner
        IconBtnBorder        = $brush.Line
        IconBtnFg            = $brush.Secondary
        IconBtnActiveBg      = $brush.Accent
        IconBtnActiveBorder  = $brush.Accent
        IconBtnActiveFg      = $brush.AccentInk
        PctPillBg            = $brush.Surface
        PctPillFg            = $brush.Fg
        AgColor              = $brush.Native
        CodexColor           = $brush.Done
        DshColor             = $brush.Dsh
        ErrorColor           = $brush.Error
        WarnColor            = $brush.Warn
        IdleColor            = $brush.Faint
        RowBgNative          = $brush.Surface
        RowBgCodex           = $brush.Surface
        RowBgDsh             = $brush.Surface
        RowBgError           = $brush.ErrorBg
        RowBgDone            = $brush.Surface
        RowHighlightBorder   = $brush.Error
        BadgeNativeBg        = $brush.Native
        BadgeCodexBg         = $brush.Done
        BadgeDshBg           = $brush.Dsh
        BadgeErrorBg         = $brush.Error
        BadgeDoneBg          = $brush.Muted
        BadgeFg              = $brush.AccentInk
        DanmakuNativeBg      = $brush.Inner
        DanmakuNativeBorder  = $brush.Native
        DanmakuCodexBg       = $brush.Inner
        DanmakuCodexBorder   = $brush.Done
        DanmakuDshBg         = $brush.Inner
        DanmakuDshBorder     = $brush.Dsh
        DanmakuDoneBg        = $brush.Inner
        DanmakuDoneBorder    = $brush.Done
        DanmakuErrorBg       = $brush.Inner
        DanmakuErrorBorder   = $brush.Error
        DanmakuWarnBg        = $brush.Inner
        DanmakuWarnBorder    = $brush.WarnEdge
        DanmakuFg            = $brush.Fg
        EnergyColor          = $brush.Energy
    }
}

function Get-HudCornerRadius {
    param([hashtable]$Palette, [string]$Key, [double]$Default)
    $radius = if ($null -ne $Palette -and $Palette.ContainsKey($Key) -and $null -ne $Palette[$Key]) { [double]$Palette[$Key] } else { $Default }
    return (New-Object System.Windows.CornerRadius($radius))
}

function Get-ThemePalette {
    param(
        [bool]$IsDark,
        [ValidateSet("frosted", "lumina", "aegis", "mochi", "tactile", "cyber", "tokusatsu", "meadow", "avengers")]
        [string]$Skin = "frosted"
    )
    if ($Skin -eq "tactile") {
        if ($IsDark) {
            return @{
                IsDark               = $true
                Skin                 = "tactile"
                BorderThickness      = 1.6
                GoalBorderThickness  = 1.5
                ShadowColor          = "#09090B"
                ShadowBlur           = 0.0
                ShadowDepth          = 3.0
                CardShadowBlur       = 0.0
                CardShadowDepth      = 4.0
                ShadowOpacity        = 0.95
                GoalShadowOpacity    = 0.0
                PillBg               = ConvertTo-Brush "#FF222227"
                PillBorder           = ConvertTo-Brush "#FF52525B"
                CardBg               = ConvertTo-Brush "#FF222227"
                CardBorder           = ConvertTo-Brush "#FF71717A"
                GoalBg               = ConvertTo-Brush "#FF292930"
                GoalBorder           = ConvertTo-Brush "#FF52525B"
                PickerBg             = ConvertTo-Brush "#FF232329"
                PickerBorder         = ConvertTo-Brush "#FF71717A"
                PickerItemHover      = ConvertTo-Brush "#33BEF264"
                TextPrimary          = ConvertTo-Brush "#FFF4F0E6"
                TextSecondary        = ConvertTo-Brush "#FFD6D1C4"
                TextMuted            = ConvertTo-Brush "#FFA1A1AA"
                Divider              = ConvertTo-Brush "#33F4F0E6"
                TrackBg              = ConvertTo-Brush "#FF34343D"
                BarFill              = New-LinearBrush "#FFBEF264" "#FF22D3EE" 0 0 1 0
                TickFilled           = ConvertTo-Brush "#FFBEF264"
                TickEmpty            = ConvertTo-Brush "#FF52525B"
                FollowOnBg           = ConvertTo-Brush "#FFBEF264"
                FollowOnBorder       = ConvertTo-Brush "#FF09090B"
                FollowOnFg           = ConvertTo-Brush "#FF18181B"
                FollowOffBg          = ConvertTo-Brush "#FF2F2F37"
                FollowOffBorder      = ConvertTo-Brush "#FF52525B"
                FollowOffFg          = ConvertTo-Brush "#FFD6D1C4"
                DanmakuBtnBg         = ConvertTo-Brush "#FF2F2F37"
                DanmakuBtnBorder     = ConvertTo-Brush "#FF52525B"
                DanmakuBtnFg         = ConvertTo-Brush "#FFF4F0E6"
                IconBtnBg            = ConvertTo-Brush "#FF2C2C34"
                IconBtnBorder        = ConvertTo-Brush "#FF52525B"
                IconBtnFg            = ConvertTo-Brush "#FFF4F0E6"
                IconBtnActiveBg      = ConvertTo-Brush "#33BEF264"
                IconBtnActiveBorder  = ConvertTo-Brush "#FFBEF264"
                IconBtnActiveFg      = ConvertTo-Brush "#FFBEF264"
                PctPillBg            = ConvertTo-Brush "#FF2F2F37"
                PctPillFg            = ConvertTo-Brush "#FFF4F0E6"
                AgColor              = ConvertTo-Brush "#FFA78BFA"
                CodexColor           = ConvertTo-Brush "#FF34D399"
                DshColor             = ConvertTo-Brush "#FF22D3EE"
                ErrorColor           = ConvertTo-Brush "#FFF87171"
                WarnColor            = ConvertTo-Brush "#FFFACC15"
                IdleColor            = ConvertTo-Brush "#FFA1A1AA"
                RowBgNative          = ConvertTo-Brush "#FF2B2838"
                RowBgCodex           = ConvertTo-Brush "#FF21312B"
                RowBgDsh             = ConvertTo-Brush "#FF1E2D38"
                RowBgError           = ConvertTo-Brush "#FF362024"
                RowBgDone            = ConvertTo-Brush "#FF28282F"
                RowHighlightBorder   = ConvertTo-Brush "#FFF87171"
                BadgeNativeBg        = ConvertTo-Brush "#FF8B5CF6"
                BadgeCodexBg         = ConvertTo-Brush "#FF10B981"
                BadgeDshBg           = ConvertTo-Brush "#FF0891B2"
                BadgeErrorBg         = ConvertTo-Brush "#FFEF4444"
                BadgeDoneBg          = ConvertTo-Brush "#FF3F3F46"
                BadgeFg              = ConvertTo-Brush "#FFFFFFFF"
                DanmakuNativeBg      = ConvertTo-Brush "#FF262136"
                DanmakuNativeBorder  = ConvertTo-Brush "#FFA78BFA"
                DanmakuCodexBg       = ConvertTo-Brush "#FF1B2E26"
                DanmakuCodexBorder   = ConvertTo-Brush "#FF34D399"
                DanmakuDshBg         = ConvertTo-Brush "#FF182A34"
                DanmakuDshBorder     = ConvertTo-Brush "#FF22D3EE"
                DanmakuDoneBg        = ConvertTo-Brush "#FF1F2B1D"
                DanmakuDoneBorder    = ConvertTo-Brush "#FFBEF264"
                DanmakuErrorBg       = ConvertTo-Brush "#FF31171B"
                DanmakuErrorBorder   = ConvertTo-Brush "#FFF87171"
                DanmakuWarnBg        = ConvertTo-Brush "#FF312A16"
                DanmakuWarnBorder    = ConvertTo-Brush "#FFFACC15"
                DanmakuFg            = ConvertTo-Brush "#FFF4F0E6"
            }
        }
        return @{
            IsDark               = $false
            Skin                 = "tactile"
            BorderThickness      = 1.6
            GoalBorderThickness  = 1.5
            ShadowColor          = "#18181B"
            ShadowBlur           = 0.0
            ShadowDepth          = 3.0
            CardShadowBlur       = 0.0
            CardShadowDepth      = 4.0
            ShadowOpacity        = 0.95
            GoalShadowOpacity    = 0.0
            PillBg               = ConvertTo-Brush "#FFFFFDF8"
            PillBorder           = ConvertTo-Brush "#FF18181B"
            CardBg               = ConvertTo-Brush "#FFFFFDF8"
            CardBorder           = ConvertTo-Brush "#FF18181B"
            GoalBg               = ConvertTo-Brush "#FFFFFFFF"
            GoalBorder           = ConvertTo-Brush "#FF18181B"
            PickerBg             = ConvertTo-Brush "#FFFFFDF8"
            PickerBorder         = ConvertTo-Brush "#FF18181B"
            PickerItemHover      = ConvertTo-Brush "#FFECFCCB"
            TextPrimary          = ConvertTo-Brush "#FF18181B"
            TextSecondary        = ConvertTo-Brush "#FF333338"
            TextMuted            = ConvertTo-Brush "#FF57534E"
            Divider              = ConvertTo-Brush "#3818181B"
            TrackBg              = ConvertTo-Brush "#FFE6DCC9"
            BarFill              = New-LinearBrush "#FFA3E635" "#FFFACC15" 0 0 1 0
            TickFilled           = ConvertTo-Brush "#FF4D7C0F"
            TickEmpty            = ConvertTo-Brush "#FFA8A29E"
            FollowOnBg           = ConvertTo-Brush "#FFA3E635"
            FollowOnBorder       = ConvertTo-Brush "#FF18181B"
            FollowOnFg           = ConvertTo-Brush "#FF18181B"
            FollowOffBg          = ConvertTo-Brush "#FFEFE8DA"
            FollowOffBorder      = ConvertTo-Brush "#FF18181B"
            FollowOffFg          = ConvertTo-Brush "#FF333338"
            DanmakuBtnBg         = ConvertTo-Brush "#FFEFE8DA"
            DanmakuBtnBorder     = ConvertTo-Brush "#FF18181B"
            DanmakuBtnFg         = ConvertTo-Brush "#FF18181B"
            IconBtnBg            = ConvertTo-Brush "#FFFFFFFF"
            IconBtnBorder        = ConvertTo-Brush "#FF18181B"
            IconBtnFg            = ConvertTo-Brush "#FF18181B"
            IconBtnActiveBg      = ConvertTo-Brush "#FFECFCCB"
            IconBtnActiveBorder  = ConvertTo-Brush "#FF18181B"
            IconBtnActiveFg      = ConvertTo-Brush "#FF3F6212"
            PctPillBg            = ConvertTo-Brush "#FFEFE8DA"
            PctPillFg            = ConvertTo-Brush "#FF18181B"
            AgColor              = ConvertTo-Brush "#FF7C3AED"
            CodexColor           = ConvertTo-Brush "#FF059669"
            DshColor             = ConvertTo-Brush "#FF0E7490"
            ErrorColor           = ConvertTo-Brush "#FFDC2626"
            WarnColor            = ConvertTo-Brush "#FFD97706"
            IdleColor            = ConvertTo-Brush "#FF78716C"
            RowBgNative          = ConvertTo-Brush "#FFF6F1E7"
            RowBgCodex           = ConvertTo-Brush "#FFF6F1E7"
            RowBgDsh             = ConvertTo-Brush "#FFF6F1E7"
            RowBgError           = ConvertTo-Brush "#FFFEE2E2"
            RowBgDone            = ConvertTo-Brush "#FFF6F1E7"
            RowHighlightBorder   = ConvertTo-Brush "#FFDC2626"
            BadgeNativeBg        = ConvertTo-Brush "#FF7C3AED"
            BadgeCodexBg         = ConvertTo-Brush "#FF059669"
            BadgeDshBg           = ConvertTo-Brush "#FF0E7490"
            BadgeErrorBg         = ConvertTo-Brush "#FFDC2626"
            BadgeDoneBg          = ConvertTo-Brush "#FF57534E"
            BadgeFg              = ConvertTo-Brush "#FFFFFFFF"
            DanmakuNativeBg      = ConvertTo-Brush "#FFF3EEFF"
            DanmakuNativeBorder  = ConvertTo-Brush "#FF18181B"
            DanmakuCodexBg       = ConvertTo-Brush "#FFECFCCB"
            DanmakuCodexBorder   = ConvertTo-Brush "#FF18181B"
            DanmakuDshBg         = ConvertTo-Brush "#FFE0F7FA"
            DanmakuDshBorder     = ConvertTo-Brush "#FF18181B"
            DanmakuDoneBg        = ConvertTo-Brush "#FFECFCCB"
            DanmakuDoneBorder    = ConvertTo-Brush "#FF18181B"
            DanmakuErrorBg       = ConvertTo-Brush "#FFFEE2E2"
            DanmakuErrorBorder   = ConvertTo-Brush "#FFDC2626"
            DanmakuWarnBg        = ConvertTo-Brush "#FFFEF3C7"
            DanmakuWarnBorder    = ConvertTo-Brush "#FF18181B"
            DanmakuFg            = ConvertTo-Brush "#FF18181B"
        }
    }

    if ($Skin -eq "cyber") {
        if ($IsDark) {
            return @{
                IsDark               = $true
                Skin                 = "cyber"
                BorderThickness      = 1.0
                GoalBorderThickness  = 1.0
                ShadowColor          = "#0891B2"
                ShadowBlur           = 22.0
                ShadowDepth          = 4.0
                CardShadowBlur       = 24.0
                CardShadowDepth      = 5.0
                ShadowOpacity        = 0.42
                GoalShadowOpacity    = 0.22
                PillBg               = New-LinearBrush "#F20C1322" "#F4070B14" 0 0 0 1
                PillBorder           = ConvertTo-Brush "#7322D3EE"
                CardBg               = New-LinearBrush "#F40A101E" "#F6060A13" 0 0 0 1
                CardBorder           = ConvertTo-Brush "#7A22D3EE"
                GoalBg               = ConvertTo-Brush "#D9101A2E"
                GoalBorder           = ConvertTo-Brush "#4D22D3EE"
                PickerBg             = ConvertTo-Brush "#F50B1220"
                PickerBorder         = ConvertTo-Brush "#6622D3EE"
                PickerItemHover      = ConvertTo-Brush "#33F59E0B"
                TextPrimary          = ConvertTo-Brush "#FFEEF6FF"
                TextSecondary        = ConvertTo-Brush "#FFBFD2E8"
                TextMuted            = ConvertTo-Brush "#FF7F97B4"
                Divider              = ConvertTo-Brush "#3822D3EE"
                TrackBg              = ConvertTo-Brush "#FF17243E"
                BarFill              = New-LinearBrush "#FFF59E0B" "#FF22D3EE" 0 0 1 0
                TickFilled           = ConvertTo-Brush "#FFFBBF24"
                TickEmpty            = ConvertTo-Brush "#FF2A4260"
                FollowOnBg           = New-LinearBrush "#FFF59E0B" "#FFFBBF24" 0 0 1 0
                FollowOnBorder       = ConvertTo-Brush "#99FBBF24"
                FollowOnFg           = ConvertTo-Brush "#FF070B14"
                FollowOffBg          = ConvertTo-Brush "#FF162238"
                FollowOffBorder      = ConvertTo-Brush "#4D22D3EE"
                FollowOffFg          = ConvertTo-Brush "#FFBFD2E8"
                DanmakuBtnBg         = ConvertTo-Brush "#FF162238"
                DanmakuBtnBorder     = ConvertTo-Brush "#4D22D3EE"
                DanmakuBtnFg         = ConvertTo-Brush "#FFEEF6FF"
                IconBtnBg            = ConvertTo-Brush "#FF101A2E"
                IconBtnBorder        = ConvertTo-Brush "#4D22D3EE"
                IconBtnFg            = ConvertTo-Brush "#FFBFD2E8"
                IconBtnActiveBg      = ConvertTo-Brush "#33F59E0B"
                IconBtnActiveBorder  = ConvertTo-Brush "#99F59E0B"
                IconBtnActiveFg      = ConvertTo-Brush "#FFFBBF24"
                PctPillBg            = ConvertTo-Brush "#FF17243E"
                PctPillFg            = ConvertTo-Brush "#FFEEF6FF"
                AgColor              = ConvertTo-Brush "#FFC084FC"
                CodexColor           = ConvertTo-Brush "#FF22D3EE"
                DshColor             = ConvertTo-Brush "#FFF59E0B"
                ErrorColor           = ConvertTo-Brush "#FFFB7185"
                WarnColor            = ConvertTo-Brush "#FFFBBF24"
                IdleColor            = ConvertTo-Brush "#FF7F97B4"
                RowBgNative          = New-LinearBrush "#3D7C3AED" "#1A0F172A" 0 0 1 0
                RowBgCodex           = New-LinearBrush "#3806B6D4" "#1A0F172A" 0 0 1 0
                RowBgDsh             = New-LinearBrush "#3DF59E0B" "#1A0F172A" 0 0 1 0
                RowBgError           = New-LinearBrush "#4AFB7185" "#1A0F172A" 0 0 1 0
                RowBgDone            = ConvertTo-Brush "#1A22D3EE"
                RowHighlightBorder   = ConvertTo-Brush "#FFFB7185"
                BadgeNativeBg        = ConvertTo-Brush "#FF7C3AED"
                BadgeCodexBg         = ConvertTo-Brush "#FF0891B2"
                BadgeDshBg           = ConvertTo-Brush "#FFD97706"
                BadgeErrorBg         = ConvertTo-Brush "#FFE11D48"
                BadgeDoneBg          = ConvertTo-Brush "#FF1E3252"
                BadgeFg              = ConvertTo-Brush "#FFFFFFFF"
                DanmakuNativeBg      = ConvertTo-Brush "#F0181532"
                DanmakuNativeBorder  = ConvertTo-Brush "#FFC084FC"
                DanmakuCodexBg       = ConvertTo-Brush "#F00D222B"
                DanmakuCodexBorder   = ConvertTo-Brush "#FF22D3EE"
                DanmakuDshBg         = ConvertTo-Brush "#F0251C0E"
                DanmakuDshBorder     = ConvertTo-Brush "#FFF59E0B"
                DanmakuDoneBg        = ConvertTo-Brush "#F00D222B"
                DanmakuDoneBorder    = ConvertTo-Brush "#FF22D3EE"
                DanmakuErrorBg       = ConvertTo-Brush "#F22A111D"
                DanmakuErrorBorder   = ConvertTo-Brush "#FFFB7185"
                DanmakuWarnBg        = ConvertTo-Brush "#F2291E0B"
                DanmakuWarnBorder    = ConvertTo-Brush "#FFFBBF24"
                DanmakuFg            = ConvertTo-Brush "#FFEEF6FF"
            }
        }
        return @{
            IsDark               = $false
            Skin                 = "cyber"
            BorderThickness      = 1.0
            GoalBorderThickness  = 1.0
            ShadowColor          = "#2D2010"
            ShadowBlur           = 18.0
            ShadowDepth          = 4.0
            CardShadowBlur       = 22.0
            CardShadowDepth      = 5.0
            ShadowOpacity        = 0.18
            GoalShadowOpacity    = 0.10
            PillBg               = New-LinearBrush "#F4FCF9F3" "#F0F3ECE0" 0 0 0 1
            PillBorder           = ConvertTo-Brush "#66B45309"
            CardBg               = New-LinearBrush "#F6FDFAF5" "#F2EFE8DC" 0 0 0 1
            CardBorder           = ConvertTo-Brush "#66B45309"
            GoalBg               = ConvertTo-Brush "#FAFFFDF9"
            GoalBorder           = ConvertTo-Brush "#40B45309"
            PickerBg             = ConvertTo-Brush "#FAFFFDF9"
            PickerBorder         = ConvertTo-Brush "#55B45309"
            PickerItemHover      = ConvertTo-Brush "#26D97706"
            TextPrimary          = ConvertTo-Brush "#FF1B2228"
            TextSecondary        = ConvertTo-Brush "#FF3B4650"
            TextMuted            = ConvertTo-Brush "#FF5D6770"
            Divider              = ConvertTo-Brush "#33B45309"
            TrackBg              = ConvertTo-Brush "#FFD9CCB9"
            BarFill              = New-LinearBrush "#FFD97706" "#FF0F766E" 0 0 1 0
            TickFilled           = ConvertTo-Brush "#FFB45309"
            TickEmpty            = ConvertTo-Brush "#FFBFA98E"
            FollowOnBg           = New-LinearBrush "#FFD97706" "#FFB45309" 0 0 1 0
            FollowOnBorder       = ConvertTo-Brush "#FF92400E"
            FollowOnFg           = ConvertTo-Brush "#FFFFFBEB"
            FollowOffBg          = ConvertTo-Brush "#FFEEE6D8"
            FollowOffBorder      = ConvertTo-Brush "#40B45309"
            FollowOffFg          = ConvertTo-Brush "#FF3B4650"
            DanmakuBtnBg         = ConvertTo-Brush "#FFEEE6D8"
            DanmakuBtnBorder     = ConvertTo-Brush "#40B45309"
            DanmakuBtnFg         = ConvertTo-Brush "#FF1B2228"
            IconBtnBg            = ConvertTo-Brush "#FFFFFDF9"
            IconBtnBorder        = ConvertTo-Brush "#40B45309"
            IconBtnFg            = ConvertTo-Brush "#FF1B2228"
            IconBtnActiveBg      = ConvertTo-Brush "#29D97706"
            IconBtnActiveBorder  = ConvertTo-Brush "#FFB45309"
            IconBtnActiveFg      = ConvertTo-Brush "#FF92400E"
            PctPillBg            = ConvertTo-Brush "#FFEEE6D8"
            PctPillFg            = ConvertTo-Brush "#FF1B2228"
            AgColor              = ConvertTo-Brush "#FF7C3AED"
            CodexColor           = ConvertTo-Brush "#FF0F766E"
            DshColor             = ConvertTo-Brush "#FFB45309"
            ErrorColor           = ConvertTo-Brush "#FFBE123C"
            WarnColor            = ConvertTo-Brush "#FFB45309"
            IdleColor            = ConvertTo-Brush "#FF7D868E"
            RowBgNative          = ConvertTo-Brush "#00FFFFFF"
            RowBgCodex           = ConvertTo-Brush "#00FFFFFF"
            RowBgDsh             = ConvertTo-Brush "#00FFFFFF"
            RowBgError           = ConvertTo-Brush "#18BE123C"
            RowBgDone            = ConvertTo-Brush "#00FFFFFF"
            RowHighlightBorder   = ConvertTo-Brush "#FFBE123C"
            BadgeNativeBg        = ConvertTo-Brush "#FF7C3AED"
            BadgeCodexBg         = ConvertTo-Brush "#FF0F766E"
            BadgeDshBg           = ConvertTo-Brush "#FFB45309"
            BadgeErrorBg         = ConvertTo-Brush "#FFBE123C"
            BadgeDoneBg          = ConvertTo-Brush "#FF5D6770"
            BadgeFg              = ConvertTo-Brush "#FFFFFFFF"
            DanmakuNativeBg      = ConvertTo-Brush "#F0F2ECFE"
            DanmakuNativeBorder  = ConvertTo-Brush "#997C3AED"
            DanmakuCodexBg       = ConvertTo-Brush "#F0E6F7F5"
            DanmakuCodexBorder   = ConvertTo-Brush "#FF0F766E"
            DanmakuDshBg         = ConvertTo-Brush "#F0FDF3E4"
            DanmakuDshBorder     = ConvertTo-Brush "#FFB45309"
            DanmakuDoneBg        = ConvertTo-Brush "#F0E6F7F5"
            DanmakuDoneBorder    = ConvertTo-Brush "#FF0F766E"
            DanmakuErrorBg       = ConvertTo-Brush "#F2FDE8EC"
            DanmakuErrorBorder   = ConvertTo-Brush "#FFBE123C"
            DanmakuWarnBg        = ConvertTo-Brush "#F2FEF3C7"
            DanmakuWarnBorder    = ConvertTo-Brush "#FFB45309"
            DanmakuFg            = ConvertTo-Brush "#FF1B2228"
        }
    }

    if ($Skin -ne "frosted") {
        return (New-HudSkinPalette -IsDark $IsDark -Skin $Skin)
    }

    # Default skin: frosted (existing Light Pearl & Dark Obsidian preserved untouched)
    if ($IsDark) {
        return @{
            IsDark               = $true
            Skin                 = "frosted"
            BorderThickness      = 1.2
            GoalBorderThickness  = 1.0
            ShadowColor          = "#0F172A"
            ShadowBlur           = 16.0
            ShadowDepth          = 4.0
            CardShadowBlur       = 22.0
            CardShadowDepth      = 6.0
            PillBg               = New-LinearBrush "#F01A202C" "#F0111620" 0 0 0 1
            PillBorder           = ConvertTo-Brush "#5564748B"
            CardBg               = New-LinearBrush "#F2171D28" "#F210141D" 0 0 0 1
            CardBorder           = ConvertTo-Brush "#5A475569"
            GoalBg               = ConvertTo-Brush "#CC1C2331"
            GoalBorder           = ConvertTo-Brush "#3D475569"
            PickerBg             = ConvertTo-Brush "#F5121722"
            PickerBorder         = ConvertTo-Brush "#4D475569"
            PickerItemHover      = ConvertTo-Brush "#3338BDF8"
            TextPrimary          = ConvertTo-Brush "#F8FAFC"
            TextSecondary        = ConvertTo-Brush "#94A3B8"
            TextMuted            = ConvertTo-Brush "#64748B"
            Divider              = ConvertTo-Brush "#2E475569"
            TrackBg              = ConvertTo-Brush "#1E293B"
            BarFill              = New-LinearBrush "#A3E635" "#D9F99D" 0 0 1 0
            TickFilled           = ConvertTo-Brush "#A3E635"
            TickEmpty            = ConvertTo-Brush "#334155"
            FollowOnBg           = New-LinearBrush "#D9F99D" "#A3E635" 0 0 1 0
            FollowOnBorder       = ConvertTo-Brush "#80BEF264"
            FollowOnFg           = ConvertTo-Brush "#0F172A"
            FollowOffBg          = ConvertTo-Brush "#232A36"
            FollowOffBorder      = ConvertTo-Brush "#3D475569"
            FollowOffFg          = ConvertTo-Brush "#CBD5E1"
            DanmakuBtnBg         = ConvertTo-Brush "#232A36"
            DanmakuBtnBorder     = ConvertTo-Brush "#3D475569"
            DanmakuBtnFg         = ConvertTo-Brush "#E2E8F0"
            IconBtnBg            = ConvertTo-Brush "#1E2532"
            IconBtnBorder        = ConvertTo-Brush "#38475569"
            IconBtnFg            = ConvertTo-Brush "#CBD5E1"
            IconBtnActiveBg      = ConvertTo-Brush "#33A3E635"
            IconBtnActiveBorder  = ConvertTo-Brush "#99A3E635"
            IconBtnActiveFg      = ConvertTo-Brush "#BEF264"
            PctPillBg            = ConvertTo-Brush "#252E3D"
            PctPillFg            = ConvertTo-Brush "#E2E8F0"
            AgColor              = ConvertTo-Brush "#A78BFA"
            CodexColor           = ConvertTo-Brush "#34D399"
            DshColor             = ConvertTo-Brush "#60A5FA"
            ErrorColor           = ConvertTo-Brush "#F87171"
            WarnColor            = ConvertTo-Brush "#FBBF24"
            IdleColor            = ConvertTo-Brush "#94A3B8"
            RowBgNative          = New-LinearBrush "#458B5CF6" "#181E293B" 0 0 1 0
            RowBgCodex           = New-LinearBrush "#4010B981" "#181E293B" 0 0 1 0
            RowBgDsh             = New-LinearBrush "#403B82F6" "#181E293B" 0 0 1 0
            RowBgError           = New-LinearBrush "#4AEF4444" "#181E293B" 0 0 1 0
            RowBgDone            = ConvertTo-Brush "#18FFFFFF"
            RowHighlightBorder   = ConvertTo-Brush "#F87171"
            BadgeNativeBg        = ConvertTo-Brush "#8B5CF6"
            BadgeCodexBg         = ConvertTo-Brush "#10B981"
            BadgeDshBg           = ConvertTo-Brush "#3B82F6"
            BadgeErrorBg         = ConvertTo-Brush "#EF4444"
            BadgeDoneBg          = ConvertTo-Brush "#334155"
            BadgeFg              = ConvertTo-Brush "#FFFFFF"
            DanmakuNativeBg      = ConvertTo-Brush "#EB1E1B33"
            DanmakuNativeBorder  = ConvertTo-Brush "#A78BFA"
            DanmakuCodexBg       = ConvertTo-Brush "#EB112922"
            DanmakuCodexBorder   = ConvertTo-Brush "#34D399"
            DanmakuDshBg         = ConvertTo-Brush "#EB142338"
            DanmakuDshBorder     = ConvertTo-Brush "#60A5FA"
            DanmakuDoneBg        = ConvertTo-Brush "#EB102A21"
            DanmakuDoneBorder    = ConvertTo-Brush "#34D399"
            DanmakuErrorBg       = ConvertTo-Brush "#F031161A"
            DanmakuErrorBorder   = ConvertTo-Brush "#F87171"
            DanmakuWarnBg        = ConvertTo-Brush "#F02E2311"
            DanmakuWarnBorder    = ConvertTo-Brush "#FBBF24"
            DanmakuFg            = ConvertTo-Brush "#F8FAFC"
            ShadowOpacity        = 0.55
            GoalShadowOpacity    = 0.25
        }
    }
    return @{
        IsDark               = $false
        Skin                 = "frosted"
        BorderThickness      = 1.2
        GoalBorderThickness  = 1.0
        ShadowColor          = "#0F172A"
        ShadowBlur           = 16.0
        ShadowDepth          = 4.0
        CardShadowBlur       = 22.0
        CardShadowDepth      = 6.0
        PillBg               = New-LinearBrush "#F2FFFFFF" "#EDF1F5F9" 0 0 0 1
        PillBorder           = ConvertTo-Brush "#59475569"
        CardBg               = New-LinearBrush "#F6F8FAFC" "#F0EBF0F6" 0 0 0 1
        CardBorder           = ConvertTo-Brush "#66475569"
        GoalBg               = ConvertTo-Brush "#FAFFFFFF"
        GoalBorder           = ConvertTo-Brush "#2E94A3B8"
        PickerBg             = ConvertTo-Brush "#FAFFFFFF"
        PickerBorder         = ConvertTo-Brush "#4094A3B8"
        PickerItemHover      = ConvertTo-Brush "#1F84CC16"
        TextPrimary          = ConvertTo-Brush "#0F172A"
        TextSecondary        = ConvertTo-Brush "#475569"
        TextMuted            = ConvertTo-Brush "#64748B"
        Divider              = ConvertTo-Brush "#CBD5E1"
        TrackBg              = ConvertTo-Brush "#475569"
        BarFill              = New-LinearBrush "#A3E635" "#5EEAD4" 0 0 1 0
        TickFilled           = ConvertTo-Brush "#65A30D"
        TickEmpty            = ConvertTo-Brush "#94A3B8"
        FollowOnBg           = New-LinearBrush "#A3E635" "#84CC16" 0 0 1 0
        FollowOnBorder       = ConvertTo-Brush "#6665A30D"
        FollowOnFg           = ConvertTo-Brush "#0F172A"
        FollowOffBg          = ConvertTo-Brush "#E2E8F0"
        FollowOffBorder      = ConvertTo-Brush "#CBD5E1"
        FollowOffFg          = ConvertTo-Brush "#475569"
        DanmakuBtnBg         = ConvertTo-Brush "#E2E8F0"
        DanmakuBtnBorder     = ConvertTo-Brush "#CBD5E1"
        DanmakuBtnFg         = ConvertTo-Brush "#1E293B"
        IconBtnBg            = ConvertTo-Brush "#F5FFFFFF"
        IconBtnBorder        = ConvertTo-Brush "#CBD5E1"
        IconBtnFg            = ConvertTo-Brush "#1E293B"
        IconBtnActiveBg      = ConvertTo-Brush "#DCFCE7"
        IconBtnActiveBorder  = ConvertTo-Brush "#4ADE80"
        IconBtnActiveFg      = ConvertTo-Brush "#15803D"
        PctPillBg            = ConvertTo-Brush "#E2E8F0"
        PctPillFg            = ConvertTo-Brush "#1E293B"
        AgColor              = ConvertTo-Brush "#8B5CF6"
        CodexColor           = ConvertTo-Brush "#10B981"
        DshColor             = ConvertTo-Brush "#3B82F6"
        ErrorColor           = ConvertTo-Brush "#EF4444"
        WarnColor            = ConvertTo-Brush "#D97706"
        IdleColor            = ConvertTo-Brush "#94A3B8"
        RowBgNative          = ConvertTo-Brush "#00FFFFFF"
        RowBgCodex           = ConvertTo-Brush "#00FFFFFF"
        RowBgDsh             = ConvertTo-Brush "#00FFFFFF"
        RowBgError           = ConvertTo-Brush "#18EF4444"
        RowBgDone            = ConvertTo-Brush "#00FFFFFF"
        RowHighlightBorder   = ConvertTo-Brush "#EF4444"
        BadgeNativeBg        = ConvertTo-Brush "#8B5CF6"
        BadgeCodexBg         = ConvertTo-Brush "#10B981"
        BadgeDshBg           = ConvertTo-Brush "#3B82F6"
        BadgeErrorBg         = ConvertTo-Brush "#EF4444"
        BadgeDoneBg          = ConvertTo-Brush "#64748B"
        BadgeFg              = ConvertTo-Brush "#FFFFFF"
        DanmakuNativeBg      = ConvertTo-Brush "#EBEDE9FE"
        DanmakuNativeBorder  = ConvertTo-Brush "#808B5CF6"
        DanmakuCodexBg       = ConvertTo-Brush "#EBDCFCE7"
        DanmakuCodexBorder   = ConvertTo-Brush "#8010B981"
        DanmakuDshBg         = ConvertTo-Brush "#EBDBEAFE"
        DanmakuDshBorder     = ConvertTo-Brush "#803B82F6"
        DanmakuDoneBg        = ConvertTo-Brush "#EBDCFCE7"
        DanmakuDoneBorder    = ConvertTo-Brush "#8010B981"
        DanmakuErrorBg       = ConvertTo-Brush "#F0FEE2E2"
        DanmakuErrorBorder   = ConvertTo-Brush "#99EF4444"
        DanmakuWarnBg        = ConvertTo-Brush "#F0FEF3C7"
        DanmakuWarnBorder    = ConvertTo-Brush "#99F59E0B"
        DanmakuFg            = ConvertTo-Brush "#0F172A"
        ShadowOpacity        = 0.22
        GoalShadowOpacity    = 0.08
    }
}

function New-HudWindowFromXaml {
    $sr = New-Object System.IO.StringReader($script:HudXaml)
    $xr = [System.Xml.XmlReader]::Create($sr)
    try {
        return [System.Windows.Markup.XamlReader]::Load($xr)
    } finally {
        $xr.Close()
        $sr.Dispose()
    }
}

# ==============================================================================
# 7. Self-Test Mode (-SelfTest): Compiles C#/XAML & Verifies Diff/Clamp/Prefs
# ==============================================================================
if ($SelfTest) {
    $checksPassed = 0

    # 7.1 Verify WPF Window XAML loads and exposes all named elements
    $testWin = New-HudWindowFromXaml
    $requiredNames = @(
        "RootGrid", "TopDanmakuRow", "BottomDanmakuRow", "TopDanmakuPanel", "BottomDanmakuPanel",
        "PillBorder", "PillScaleTransform", "PillStatusDot", "PillCountText", "PillPctText", "PillBarTrack", "PillBarFill", "PillTicksGrid", "PillStatusText",
        "ExpandedCardBorder", "CardScaleTransform", "CardTranslateTransform", "CardHeaderGrid", "BtnFollow", "BtnDanmaku", "BtnPin", "BtnSkin", "IconSkin", "BtnTheme", "BtnOpenBoard", "BtnRefresh", "BtnClose",
        "GoalCardBorder", "GoalTasksText", "GoalPctText", "GoalStatusText", "GoalBarTrack", "GoalBarFill", "GoalTicksGrid",
        "FollowRowBorder", "FollowTitleText", "ColonyPickerBorder", "ColonyPickerList", "AntsSectionHeader", "AntsListPanel",
        "FooterAgText", "FooterCodexText", "FooterDshText", "FooterTotalTokText"
    )
    foreach ($n in $requiredNames) {
        $el = $testWin.FindName($n)
        if ($null -eq $el) { throw "Missing XAML element: $n" }
    }
    if ($testWin.ShowActivated) { throw "Window.ShowActivated must be False for zero focus stealing" }
    $pillEl = $testWin.FindName("PillBorder")
    if ($pillEl.Width -ne 262 -or $pillEl.Height -ne 36) { throw "Collapsed pill must be 262x36 (got $($pillEl.Width)x$($pillEl.Height))" }
    # Verify click-through contract: root grid & danmaku containers have null background
    if ($null -ne ($testWin.FindName("RootGrid")).Background) { throw "RootGrid.Background must be null for click-through" }
    if ($null -ne ($testWin.FindName("TopDanmakuPanel")).Background) { throw "TopDanmakuPanel.Background must be null" }
    if ($null -ne ($testWin.FindName("BottomDanmakuPanel")).Background) { throw "BottomDanmakuPanel.Background must be null" }
    $checksPassed++

    # 7.2 Verify all 18 skin x theme palettes have usable brushes and geometry
    $requiredBrushes = @(
        "PillBg", "PillBorder", "CardBg", "CardBorder", "GoalBg"
        "GoalBorder", "PickerBg", "PickerBorder", "PickerItemHover", "TextPrimary"
        "TextSecondary", "TextMuted", "Divider", "TrackBg", "BarFill"
        "TickFilled", "TickEmpty", "FollowOnBg", "FollowOnBorder", "FollowOnFg"
        "FollowOffBg", "FollowOffBorder", "FollowOffFg", "DanmakuBtnBg", "DanmakuBtnBorder"
        "DanmakuBtnFg", "IconBtnBg", "IconBtnBorder", "IconBtnFg", "IconBtnActiveBg"
        "IconBtnActiveBorder", "IconBtnActiveFg", "PctPillBg", "PctPillFg", "AgColor"
        "CodexColor", "DshColor", "ErrorColor", "WarnColor", "IdleColor"
        "RowBgNative", "RowBgCodex", "RowBgDsh", "RowBgError", "RowBgDone"
        "RowHighlightBorder", "BadgeNativeBg", "BadgeCodexBg", "BadgeDshBg", "BadgeErrorBg"
        "BadgeDoneBg", "BadgeFg", "DanmakuNativeBg", "DanmakuNativeBorder", "DanmakuCodexBg"
        "DanmakuCodexBorder", "DanmakuDshBg", "DanmakuDshBorder", "DanmakuDoneBg", "DanmakuDoneBorder"
        "DanmakuErrorBg", "DanmakuErrorBorder", "DanmakuWarnBg", "DanmakuWarnBorder", "DanmakuFg"
    )
    $requiredGeometry = @(
        "BorderThickness", "GoalBorderThickness", "ShadowBlur", "ShadowDepth",
        "CardShadowBlur", "CardShadowDepth", "ShadowOpacity", "GoalShadowOpacity"
    )
    $expectedBorders = @{
        frosted = 1.2; lumina = 1.0; aegis = 1.2; mochi = 2.2
        tactile = 1.6; cyber = 1.0; tokusatsu = 1.5; meadow = 2.0; avengers = 1.0
    }
    $paletteCombos = 0
    foreach ($sk in $script:HudSkins) {
        foreach ($dk in @($false, $true)) {
            $pal = Get-ThemePalette -IsDark $dk -Skin $sk
            if ($pal.IsDark -ne $dk -or $pal.Skin -ne $sk) { throw "Palette flag mismatch for $sk/$dk" }
            foreach ($key in $requiredBrushes) {
                if ($pal[$key] -isnot [System.Windows.Media.Brush]) { throw "Invalid brush $key in $sk/$dk" }
            }
            foreach ($key in $requiredGeometry) {
                if ($pal[$key] -isnot [double] -or $pal[$key] -lt 0) { throw "Invalid geometry $key in $sk/$dk" }
            }
            if ($null -eq [System.Windows.Media.ColorConverter]::ConvertFromString($pal.ShadowColor)) { throw "Missing shadow color in $sk/$dk" }
            if ($pal.BorderThickness -ne $expectedBorders[$sk]) { throw "Border thickness mismatch for $sk/$dk" }
            if ($sk -in @("tactile", "meadow", "mochi") -and $pal.ShadowBlur -ne 0.0) { throw "Shadow blur mismatch for $sk/$dk" }
            if ($sk -in @("lumina", "aegis", "mochi", "tokusatsu", "meadow", "avengers")) {
                if ($pal["EnergyColor"] -isnot [System.Windows.Media.SolidColorBrush]) { throw "Missing energy brush in $sk/$dk" }
                foreach ($key in @("PillRadius", "CardRadius", "InnerRadius", "ControlRadius", "DanmakuRadius")) {
                    if ($pal[$key] -isnot [double] -or $pal[$key] -le 0) { throw "Invalid corner radius $key in $sk/$dk" }
                }
            }
            if ($sk -eq "aegis" -and ($pal.PillRadius -ne 4.0 -or $pal.CardRadius -ne 6.0)) { throw "Aegis sharp tactical radii mismatch" }
            if ($sk -eq "mochi" -and ($pal.PillRadius -ne 18.0 -or $pal.CardRadius -ne 24.0 -or $pal.ShadowDepth -ne 4.0)) { throw "Mochi soft vinyl geometry mismatch" }
            $paletteCombos++
        }
    }
    if ($paletteCombos -ne 18) { throw "Expected 18 skin x theme palettes" }
    $checksPassed++

    # 7.3 Verify Top-Center default anchor, 262px pill clamping & top-edge danmaku flip
    $defTopCenter = Compute-DefaultTopCenterAnchor -WorkLeft 0 -WorkTop 0 -WorkWidth 1920 -PillWidth 262
    if ($defTopCenter.Left -ne 829.0 -or $defTopCenter.Top -ne 10.0) { throw "Top-Center default anchor mismatch: $($defTopCenter.Left),$($defTopCenter.Top)" }
    $clampDefault = Compute-ClampedAnchor -Left $defTopCenter.Left -Top $defTopCenter.Top -WidgetWidth 262 -WidgetHeight 36 -WorkLeft 0 -WorkTop 0 -WorkRight 1920 -WorkBottom 1040 -SnapEdges $false
    if ($clampDefault.Left -ne 829.0 -or $clampDefault.Top -ne 10.0 -or (-not $clampDefault.DanmakuBelow)) { throw "Top-Center clamping/DanmakuBelow check failed" }
    $clampTop = Compute-ClampedAnchor -Left -50 -Top 20 -WidgetWidth 262 -WidgetHeight 36 -WorkLeft 0 -WorkTop 0 -WorkRight 1920 -WorkBottom 1040 -SnapEdges $true
    if ($clampTop.Left -ne 10 -or (-not $clampTop.DanmakuBelow)) { throw "Top clamping/flip check failed" }
    $clampBot = Compute-ClampedAnchor -Left 1850 -Top 900 -WidgetWidth 262 -WidgetHeight 36 -WorkLeft 0 -WorkTop 0 -WorkRight 1920 -WorkBottom 1040 -SnapEdges $true
    if ($clampBot.Left -gt 1648 -or $clampBot.DanmakuBelow) { throw "Bottom-right clamping check failed" }
    if ((Get-NormalizedTaskStatus "recovered") -ne "recovered") { throw "Recovered task status normalization failed" }
    $checksPassed++

    # 7.4 Verify Danmaku Diff Engine
    $tracker = New-HudDiffTracker
    $t0 = [DateTime]::UtcNow
    # Snapshot 0: initial load (must emit 0 events -> no stale spam!)
    $s0 = [pscustomobject]@{
        followedColonyId = "c1"
        configConfirmed  = $true
        colony           = [pscustomobject]@{ id = "c1"; config_confirmed = 1 }
        progress         = [pscustomobject]@{ total = 2; completed = 0; working = 0; queued = 2; error = 0; pct = 0 }
        ants             = @(
            [pscustomobject]@{ name = "ui-coder"; engine = "native"; model = "gemini-2.5-pro"; role = "UI"; state = "queued"; last_duration_ms = 0; last_error = ""; total_tokens = 1200 }
            [pscustomobject]@{ name = "verifier"; engine = "codex"; model = "gpt-5.3-codex"; role = "QA"; state = "queued"; last_duration_ms = 0; last_error = ""; total_tokens = 800 }
        )
        tasks            = @(
            [pscustomobject]@{ task_id = "t1"; title = "改造悬浮窗"; assignee = "ui-coder"; status = "queued"; created_at = 1000; updated_at = 1000 }
            [pscustomobject]@{ task_id = "t2"; title = "冒烟测试"; assignee = "verifier"; status = "queued"; created_at = 1000; updated_at = 1000 }
        )
        engineTokenStats = [pscustomobject]@{ totalTokens = 2000 }
    }
    $ev0 = @(Invoke-HudDanmakuDiff -Tracker $tracker -State $s0 -DanmakuMode "all" -NowUtc $t0)
    if ($ev0.Count -ne 0) { throw "Initial snapshot should not emit stale danmaku (got $($ev0.Count))" }

    # Snapshot 1: dispatch ui-coder
    $s1 = [pscustomobject]@{
        followedColonyId = "c1"
        configConfirmed  = $true
        colony           = [pscustomobject]@{ id = "c1"; config_confirmed = 1 }
        progress         = [pscustomobject]@{ total = 2; completed = 0; working = 1; queued = 1; error = 0; pct = 0 }
        ants             = @(
            [pscustomobject]@{ name = "ui-coder"; engine = "native"; model = "gemini-2.5-pro"; role = "UI"; state = "working"; last_duration_ms = 0; last_error = ""; total_tokens = 5000 }
            [pscustomobject]@{ name = "verifier"; engine = "codex"; model = "gpt-5.3-codex"; role = "QA"; state = "queued"; last_duration_ms = 0; last_error = ""; total_tokens = 800 }
        )
        tasks            = @(
            [pscustomobject]@{ task_id = "t1"; title = "改造悬浮窗"; assignee = "ui-coder"; status = "working"; created_at = 1000; updated_at = 2000 }
            [pscustomobject]@{ task_id = "t2"; title = "冒烟测试"; assignee = "verifier"; status = "queued"; created_at = 1000; updated_at = 1000 }
        )
        engineTokenStats = [pscustomobject]@{ totalTokens = 5800 }
    }
    $ev1 = @(Invoke-HudDanmakuDiff -Tracker $tracker -State $s1 -DanmakuMode "all" -NowUtc $t0.AddSeconds(5))
    if ($ev1.Count -ne 1 -or $ev1[0].Kind -ne "dispatch" -or $ev1[0].Clickable) { throw "Dispatch diff failed" }

    # Snapshot 2: ui-coder done (42s), verifier error
    $s2 = [pscustomobject]@{
        followedColonyId = "c1"
        configConfirmed  = $true
        colony           = [pscustomobject]@{ id = "c1"; config_confirmed = 1 }
        progress         = [pscustomobject]@{ total = 2; completed = 1; working = 0; queued = 0; error = 1; pct = 50 }
        ants             = @(
            [pscustomobject]@{ name = "ui-coder"; engine = "native"; model = "gemini-2.5-pro"; role = "UI"; state = "done"; last_duration_ms = 42000; last_error = ""; total_tokens = 12000 }
            [pscustomobject]@{ name = "verifier"; engine = "codex"; model = "gpt-5.3-codex"; role = "QA"; state = "error"; last_duration_ms = 0; last_error = "测试 #4 失败"; total_tokens = 3000 }
        )
        tasks            = @(
            [pscustomobject]@{ task_id = "t1"; title = "改造悬浮窗"; assignee = "ui-coder"; status = "done"; created_at = 1000; updated_at = 43000 }
            [pscustomobject]@{ task_id = "t2"; title = "冒烟测试"; assignee = "verifier"; status = "error"; created_at = 1000; updated_at = 44000 }
        )
        engineTokenStats = [pscustomobject]@{ totalTokens = 15000 }
    }
    $ev2 = @(Invoke-HudDanmakuDiff -Tracker $tracker -State $s2 -DanmakuMode "all" -NowUtc $t0.AddSeconds(47))
    if ($ev2.Count -ne 2) { throw "Expected 2 events (done + error), got $($ev2.Count)" }
    $errEv = $ev2 | Where-Object { $_.Kind -eq "error" } | Select-Object -First 1
    $doneEv = $ev2 | Where-Object { $_.Kind -eq "done" } | Select-Object -First 1
    if ($null -eq $errEv -or (-not $errEv.Clickable) -or $errEv.TtlMs -ne 8000) { throw "Error danmaku check failed" }
    if ($null -eq $doneEv -or ($doneEv.Text -notmatch "42s")) { throw "Done danmaku duration check failed" }

    # Snapshot 3: verifier completes -> 100% milestone in "alerts" mode (should emit milestone only, not done)
    $s3 = [pscustomobject]@{
        followedColonyId = "c1"
        configConfirmed  = $true
        colony           = [pscustomobject]@{ id = "c1"; config_confirmed = 1 }
        progress         = [pscustomobject]@{ total = 2; completed = 2; working = 0; queued = 0; error = 0; pct = 100 }
        ants             = @(
            [pscustomobject]@{ name = "ui-coder"; engine = "native"; model = "gemini-2.5-pro"; role = "UI"; state = "done"; last_duration_ms = 42000; last_error = ""; total_tokens = 12000 }
            [pscustomobject]@{ name = "verifier"; engine = "codex"; model = "gpt-5.3-codex"; role = "QA"; state = "done"; last_duration_ms = 12000; last_error = ""; total_tokens = 6000 }
        )
        tasks            = @(
            [pscustomobject]@{ task_id = "t1"; title = "改造悬浮窗"; assignee = "ui-coder"; status = "done"; created_at = 1000; updated_at = 43000 }
            [pscustomobject]@{ task_id = "t2"; title = "冒烟测试"; assignee = "verifier"; status = "done"; created_at = 1000; updated_at = 56000 }
        )
        engineTokenStats = [pscustomobject]@{ totalTokens = 18000 }
    }
    $ev3 = @(Invoke-HudDanmakuDiff -Tracker $tracker -State $s3 -DanmakuMode "alerts" -NowUtc $t0.AddSeconds(60))
    if ($ev3.Count -ne 1 -or $ev3[0].Kind -ne "milestone") { throw "Alerts-mode milestone filtering failed (got $($ev3.Count))" }

    # Snapshot 4: switch to new colony awaiting config confirmation
    $s4 = [pscustomobject]@{
        followedColonyId = "c2"
        configConfirmed  = $false
        colony           = [pscustomobject]@{ id = "c2"; config_confirmed = 0 }
        progress         = [pscustomobject]@{ total = 0; completed = 0; working = 0; queued = 0; error = 0; pct = 0 }
        ants             = @()
        tasks            = @()
        engineTokenStats = [pscustomobject]@{ totalTokens = 0 }
    }
    $ev4 = @(Invoke-HudDanmakuDiff -Tracker $tracker -State $s4 -DanmakuMode "alerts" -NowUtc $t0.AddSeconds(65))
    if ($ev4.Count -ne 1 -or $ev4[0].Kind -ne "milestone" -or ($ev4[0].Text -notmatch "待确认")) { throw "Config confirmation milestone check failed" }
    $checksPassed++

    # 7.5 Verify prefs roundtrip (including skin) in temp file
    $tmpPrefs = Join-Path ([System.IO.Path]::GetTempPath()) ("ant-colony-hud-selftest-" + [Guid]::NewGuid().ToString("N") + ".json")
    try {
        foreach ($sk in $script:HudSkins) {
            $pIn = [ordered]@{ theme = "dark"; skin = $sk; danmakuMode = "alerts"; followMode = "locked"; lockedColonyId = "c1"; pinned = $true; left = 123.5; top = 234.5 }
            Save-HudPrefs -Prefs $pIn -Path $tmpPrefs
            $pOut = Read-HudPrefs -Path $tmpPrefs
            if ($pOut.theme -ne "dark" -or $pOut.skin -ne $sk -or $pOut.danmakuMode -ne "alerts" -or $pOut.followMode -ne "locked" -or (-not $pOut.pinned) -or $pOut.left -ne 123.5) {
                throw "Prefs roundtrip mismatch for $sk"
            }
        }
    } finally {
        if (Test-Path -LiteralPath $tmpPrefs) { Remove-Item -LiteralPath $tmpPrefs -Force -ErrorAction SilentlyContinue }
    }
    $checksPassed++

    # 7.6 Verify Named Pipe IPC loopback + Get-PropArray + formatters
    $testPipe = "AntColonyHudSelfTestPipe_" + [Guid]::NewGuid().ToString("N")
    $srv = New-Object AntColonyHud.PipeIpcServer($testPipe)
    try {
        $srv.Start()
        Start-Sleep -Milliseconds 60
        $sent = [AntColonyHud.PipeIpcServer]::Send($testPipe, '{"action":"focus","theme":"dark","skin":"tactile"}', 1200)
        if (-not $sent) { throw "PipeIpcServer.Send returned false" }
        $got = $null
        for ($i = 0; $i -lt 20; $i++) {
            $got = $srv.TryDequeue()
            if ($null -ne $got) { break }
            Start-Sleep -Milliseconds 30
        }
        if ($got -notmatch '"action":"focus"' -or $got -notmatch '"skin":"tactile"') { throw "PipeIpcServer roundtrip failed: $got" }
    } finally {
        $srv.Dispose()
    }
    $nullArr = Get-PropArray ([pscustomobject]@{ items = $null }) "items"
    if ($nullArr.Count -ne 0) { throw "Get-PropArray null handling failed" }
    if ((Format-CompactTokens 7260000) -ne "7.26M" -or (Format-CompactTokens 18000) -ne "18k") { throw "Token formatting check failed" }
    $actLive = Format-AntActivityDisplay -Ant ([pscustomobject]@{ last_activity_summary = "running: npm test"; last_activity_at = 94000 }) -NormState "working" -TaskTitle "执行测试" -ServerTimeMs 100000
    if ((-not $actLive.HasActivity) -or ($actLive.Display -notmatch "running: npm test") -or ($actLive.ToolTip -notmatch "最近心跳 6s 前")) { throw "Live activity formatting check failed" }
    $actFallback = Format-AntActivityDisplay -Ant ([pscustomobject]@{ name = "a1" }) -NormState "working" -TaskTitle "执行测试" -ServerTimeMs 100000
    if ($actFallback.HasActivity -or $actFallback.Display -ne "执行测试") { throw "Absent activity fallback check failed" }
    if ((Get-AntExpertTitle ([pscustomobject]@{ name = "a1"; role = "coder-sol" })) -ne "核心编码专家") { throw "Get-AntExpertTitle fallback check failed" }
    if ((Get-AntExpertTitle ([pscustomobject]@{ name = "a1"; role = "coder-sol"; expertTitle = "安全专家" })) -ne "安全专家") { throw "Get-AntExpertTitle explicit check failed" }
    $checksPassed++

    # 7.7 Verify Win32 WS_EX_NOACTIVATE, HwndSourceHook delegate, ParentPid liveness & bounded crash log
    if ([AntColonyHud.NativeHelper]::WS_EX_NOACTIVATE -ne 0x08000000) { throw "WS_EX_NOACTIVATE constant mismatch" }
    $hookDel = [Delegate]::CreateDelegate([System.Windows.Interop.HwndSourceHook], [AntColonyHud.NativeHelper], "NoActivateWndProc")
    if ($null -eq $hookDel) { throw "NoActivateWndProc delegate bind failed" }
    $handledFlag = $false
    $hookRes = [AntColonyHud.NativeHelper]::NoActivateWndProc([IntPtr]::Zero, [AntColonyHud.NativeHelper]::WM_MOUSEACTIVATE, [IntPtr]::Zero, [IntPtr]::Zero, [ref]$handledFlag)
    if ((-not $handledFlag) -or ($hookRes.ToInt32() -ne [AntColonyHud.NativeHelper]::MA_NOACTIVATE)) { throw "NoActivateWndProc return value invalid" }
    if (-not [AntColonyHud.NativeHelper]::IsProcessAlive($PID)) { throw "IsProcessAlive(current PID) must be true" }
    if (-not [AntColonyHud.NativeHelper]::IsProcessAlive(0)) { throw "IsProcessAlive(0) must be true" }

    $tmpCrash = Join-Path ([System.IO.Path]::GetTempPath()) ("ant-colony-hud-crash-selftest-" + [Guid]::NewGuid().ToString("N") + ".log")
    try {
        $bigChunk = "X" * 70000
        Write-HudCrashLog -Context "Test1" -ExceptionOrMessage $bigChunk -Path $tmpCrash
        Write-HudCrashLog -Context "Test2" -ExceptionOrMessage $bigChunk -Path $tmpCrash
        $crashLen = (Get-Item -LiteralPath $tmpCrash).Length
        if ($crashLen -le 0 -or $crashLen -gt $script:CrashLogMaxBytes) { throw "Crash log cap violated: $crashLen" }
    } finally {
        if (Test-Path -LiteralPath $tmpCrash) { Remove-Item -LiteralPath $tmpCrash -Force -ErrorAction SilentlyContinue }
    }
    $checksPassed++

    Write-Output "SELFTEST_OK checks=$checksPassed palettes=$paletteCombos xaml=ok csharp=ok noactivate=ok danmaku_diff=ok clamping=ok prefs=ok pipe_ipc=ok crash_log=ok"
    exit 0
}

# ==============================================================================
# 8. Single-Instance Guard (Named Mutex + Named Pipe Focus Handoff)
# ==============================================================================
$script:MutexCreated = $false
$script:SingleInstanceMutex = New-Object System.Threading.Mutex($true, $script:MutexName, [ref]$script:MutexCreated)
if (-not $script:MutexCreated) {
    $ipcMsg = ([ordered]@{
        action   = "focus"
        apiBase  = $ApiBase
        colonyId = $script:ExplicitColonyId
        theme    = if ($script:ExplicitTheme) { $Theme } else { "" }
        skin     = if ($script:ExplicitSkin) { $Skin } else { "" }
    } | ConvertTo-Json -Compress)
    [void][AntColonyHud.PipeIpcServer]::Send($script:PipeName, $ipcMsg, 1200)
    try { $script:SingleInstanceMutex.Dispose() } catch { }
    exit 0
}

# Start Named Pipe IPC Server on primary instance
$script:PipeServer = New-Object AntColonyHud.PipeIpcServer($script:PipeName)
$script:PipeServer.Start()

# ==============================================================================
# 9. Runtime State & Preferences Hydration
# ==============================================================================
$script:Prefs = Read-HudPrefs
if ($script:ExplicitColonyId) {
    $script:Prefs.followMode = "locked"
    $script:Prefs.lockedColonyId = $script:ExplicitColonyId
}
if ($script:ExplicitTheme) {
    $script:Prefs.theme = $Theme
}
if ($script:ExplicitSkin) {
    $script:Prefs.skin = $Skin
}

$script:PillWidth = 262.0
$script:PillHeight = 36.0
$script:CardWidth = 384.0
$script:WindowWidth = 424.0
$script:PillOffsetInWindow = ($script:WindowWidth - $script:PillWidth) / 2.0
$script:CardOffsetInWindow = ($script:WindowWidth - $script:CardWidth) / 2.0

$script:CurrentApiBase = $ApiBase
$script:IsExpanded = [bool]$script:Prefs.pinned
$script:ColonyPickerOpen = $false
$script:DanmakuBelow = $false
$script:DefaultWa = [System.Windows.SystemParameters]::WorkArea
$script:DefaultAnchor = Compute-DefaultTopCenterAnchor -WorkLeft $script:DefaultWa.Left -WorkTop $script:DefaultWa.Top -WorkWidth $script:DefaultWa.Width -PillWidth $script:PillWidth
$script:AnchorLeft = if ($null -ne $script:Prefs.left) { [double]$script:Prefs.left } else { [double]$script:DefaultAnchor.Left }
$script:AnchorTop = if ($null -ne $script:Prefs.top) { [double]$script:Prefs.top } else { [double]$script:DefaultAnchor.Top }

$script:LatestState = $null
$script:PendingRenderState = $null
$script:LastStateSignature = ""
$script:LastRenderedActiveCount = 0
$script:IsConnected = $false
$script:ConsecutiveErrors = 0
$script:PendingPollTask = $null
$script:NextPollAtUtc = [DateTime]::UtcNow
$script:NextParentCheckUtc = [DateTime]::UtcNow.AddSeconds(3)
$script:WindowHandle = [IntPtr]::Zero
$script:HwndSource = $null
$script:NoActivateHookDelegate = $null
$script:DiffTracker = New-HudDiffTracker
$script:ActiveDanmakus = New-Object System.Collections.ArrayList
$script:DanmakuStaggerIndex = 0
$script:HighlightedAntName = ""
$script:HighlightUntilUtc = [DateTime]::MinValue

# Smooth transition state (pauses heavy DOM rebuilds during 220ms/170ms morphs)
$script:TransitionGen = 0
$script:TransitionUntilUtc = [DateTime]::MinValue
$script:PendingPillHideAtUtc = $null
$script:PendingCollapseHideAtUtc = $null
$script:BottomLiftedForExpand = $false

# Hover / Collapse debounce state
$script:HoverEnterAtUtc = $null
$script:HoverLeaveAtUtc = $null
$script:PulseTick = 0
$script:LastTimerRenderSec = -1

# Drag state
$script:IsDragging = $false
$script:DragMoved = $false
$script:DragStartCursorDip = New-Object System.Windows.Point(0, 0)
$script:DragStartAnchorLeft = 0.0
$script:DragStartAnchorTop = 0.0

# ==============================================================================
# 10. Build Window & Bind Controls
# ==============================================================================
$script:Window = New-HudWindowFromXaml

$script:RootGrid            = $script:Window.FindName("RootGrid")
$script:TopDanmakuRow       = $script:Window.FindName("TopDanmakuRow")
$script:BottomDanmakuRow    = $script:Window.FindName("BottomDanmakuRow")
$script:TopDanmakuPanel     = $script:Window.FindName("TopDanmakuPanel")
$script:BottomDanmakuPanel  = $script:Window.FindName("BottomDanmakuPanel")

$script:PillBorder          = $script:Window.FindName("PillBorder")
$script:PillScaleTransform  = $script:Window.FindName("PillScaleTransform")
$script:PillShadow          = $script:Window.FindName("PillShadow")
$script:PillStatusDot       = $script:Window.FindName("PillStatusDot")
$script:PillDotGlow         = $script:Window.FindName("PillDotGlow")
$script:PillCountText       = $script:Window.FindName("PillCountText")
$script:PillPctText         = $script:Window.FindName("PillPctText")
$script:PillBarTrack        = $script:Window.FindName("PillBarTrack")
$script:PillBarFill         = $script:Window.FindName("PillBarFill")
$script:PillBarGlow         = $script:Window.FindName("PillBarGlow")
$script:PillTicksGrid       = $script:Window.FindName("PillTicksGrid")
$script:PillDivider         = $script:Window.FindName("PillDivider")
$script:PillStatusIcon      = $script:Window.FindName("PillStatusIcon")
$script:PillStatusText      = $script:Window.FindName("PillStatusText")

$script:ExpandedCardBorder     = $script:Window.FindName("ExpandedCardBorder")
$script:CardScaleTransform     = $script:Window.FindName("CardScaleTransform")
$script:CardTranslateTransform = $script:Window.FindName("CardTranslateTransform")
$script:CardShadow             = $script:Window.FindName("CardShadow")
$script:CardHeaderGrid      = $script:Window.FindName("CardHeaderGrid")
$script:BtnFollow           = $script:Window.FindName("BtnFollow")
$script:BtnFollowText       = $script:Window.FindName("BtnFollowText")
$script:BtnDanmaku          = $script:Window.FindName("BtnDanmaku")
$script:BtnDanmakuText      = $script:Window.FindName("BtnDanmakuText")
$script:BtnDanmakuDot       = $script:Window.FindName("BtnDanmakuDot")
$script:BtnPin              = $script:Window.FindName("BtnPin")
$script:BtnSkin             = $script:Window.FindName("BtnSkin")
$script:BtnTheme            = $script:Window.FindName("BtnTheme")
$script:BtnOpenBoard        = $script:Window.FindName("BtnOpenBoard")
$script:BtnRefresh          = $script:Window.FindName("BtnRefresh")
$script:BtnClose            = $script:Window.FindName("BtnClose")
$script:IconPin             = $script:Window.FindName("IconPin")
$script:IconSkin            = $script:Window.FindName("IconSkin")
$script:IconTheme           = $script:Window.FindName("IconTheme")
$script:IconOpenBoard       = $script:Window.FindName("IconOpenBoard")
$script:IconRefresh         = $script:Window.FindName("IconRefresh")
$script:IconClose           = $script:Window.FindName("IconClose")

$script:GoalCardBorder      = $script:Window.FindName("GoalCardBorder")
$script:GoalCardShadow      = $script:Window.FindName("GoalCardShadow")
$script:GoalCaptionText     = $script:Window.FindName("GoalCaptionText")
$script:GoalTasksText       = $script:Window.FindName("GoalTasksText")
$script:GoalPctPill         = $script:Window.FindName("GoalPctPill")
$script:GoalPctText         = $script:Window.FindName("GoalPctText")
$script:GoalStatusPill      = $script:Window.FindName("GoalStatusPill")
$script:GoalStatusText      = $script:Window.FindName("GoalStatusText")
$script:GoalBarTrack        = $script:Window.FindName("GoalBarTrack")
$script:GoalBarFill         = $script:Window.FindName("GoalBarFill")
$script:GoalBarGlow         = $script:Window.FindName("GoalBarGlow")
$script:GoalTicksGrid       = $script:Window.FindName("GoalTicksGrid")
$script:FollowRowBorder     = $script:Window.FindName("FollowRowBorder")
$script:FollowTitleText     = $script:Window.FindName("FollowTitleText")
$script:FollowChevronText   = $script:Window.FindName("FollowChevronText")
$script:ColonyPickerBorder  = $script:Window.FindName("ColonyPickerBorder")
$script:ColonyPickerList    = $script:Window.FindName("ColonyPickerList")

$script:AntsSectionHeader   = $script:Window.FindName("AntsSectionHeader")
$script:ConnectionHintText  = $script:Window.FindName("ConnectionHintText")
$script:AntsListPanel       = $script:Window.FindName("AntsListPanel")

$script:FooterDivider       = $script:Window.FindName("FooterDivider")
$script:FooterAgDot         = $script:Window.FindName("FooterAgDot")
$script:FooterAgText        = $script:Window.FindName("FooterAgText")
$script:FooterCodexDot      = $script:Window.FindName("FooterCodexDot")
$script:FooterCodexText     = $script:Window.FindName("FooterCodexText")
$script:FooterDshDot        = $script:Window.FindName("FooterDshDot")
$script:FooterDshText       = $script:Window.FindName("FooterDshText")
$script:FooterTotalTokText  = $script:Window.FindName("FooterTotalTokText")

# Build static tick mark rectangles inside UniformGrids
$script:PillTicks = @()
for ($i = 0; $i -lt 5; $i++) {
    $r = New-Object System.Windows.Shapes.Rectangle
    $r.Width = 1.2
    $r.Height = 4
    $r.HorizontalAlignment = "Center"
    [void]$script:PillTicksGrid.Children.Add($r)
    $script:PillTicks += $r
}
$script:GoalTicks = @()
for ($i = 0; $i -lt 10; $i++) {
    $r = New-Object System.Windows.Shapes.Rectangle
    $r.Width = 1.2
    $r.Height = 4
    $r.HorizontalAlignment = "Center"
    [void]$script:GoalTicksGrid.Children.Add($r)
    $script:GoalTicks += $r
}

# ==============================================================================
# 11. Positioning, DPI, Theme & Animation Helpers
# ==============================================================================
function Get-DpiScale {
    try {
        $src = [System.Windows.PresentationSource]::FromVisual($script:Window)
        if ($null -ne $src -and $null -ne $src.CompositionTarget) {
            $m = $src.CompositionTarget.TransformToDevice
            return [pscustomobject]@{ X = $m.M11; Y = $m.M22 }
        }
    } catch { }
    return [pscustomobject]@{ X = 1.0; Y = 1.0 }
}

function Get-CurrentWorkAreaDip {
    param([double]$RefDipX, [double]$RefDipY)
    $dpi = Get-DpiScale
    $pxX = [int][Math]::Round($RefDipX * $dpi.X)
    $pxY = [int][Math]::Round($RefDipY * $dpi.Y)
    $rectPx = [AntColonyHud.NativeHelper]::GetMonitorWorkAreaPx($pxX, $pxY)
    if ($null -ne $rectPx -and $rectPx.Length -eq 4) {
        return [pscustomobject]@{
            Left   = $rectPx[0] / $dpi.X
            Top    = $rectPx[1] / $dpi.Y
            Right  = $rectPx[2] / $dpi.X
            Bottom = $rectPx[3] / $dpi.Y
        }
    }
    $wa = [System.Windows.SystemParameters]::WorkArea
    return [pscustomobject]@{ Left = $wa.Left; Top = $wa.Top; Right = $wa.Right; Bottom = $wa.Bottom }
}

function Get-CursorDip {
    $pt = [AntColonyHud.NativeHelper]::GetCursorPosition()
    $dpi = Get-DpiScale
    return New-Object System.Windows.Point(($pt[0] / $dpi.X), ($pt[1] / $dpi.Y))
}

function Update-WindowPosition {
    param([bool]$SnapEdges = $false)
    $wa = Get-CurrentWorkAreaDip ($script:AnchorLeft + ($script:PillWidth / 2.0)) ($script:AnchorTop + ($script:PillHeight / 2.0))

    # Clamp pill anchor cleanly within monitor work area
    $pillClamped = Compute-ClampedAnchor -Left $script:AnchorLeft -Top $script:AnchorTop -WidgetWidth $script:PillWidth -WidgetHeight $script:PillHeight -WorkLeft $wa.Left -WorkTop $wa.Top -WorkRight $wa.Right -WorkBottom $wa.Bottom -SnapEdges $SnapEdges
    if (-not $script:IsExpanded -or $script:IsDragging) {
        $script:AnchorLeft = $pillClamped.Left
        $script:AnchorTop = $pillClamped.Top
    }

    $newBelow = $pillClamped.DanmakuBelow
    if ($newBelow -ne $script:DanmakuBelow) {
        $script:DanmakuBelow = $newBelow
        if ($script:DanmakuBelow) {
            $script:TopDanmakuRow.Height = New-Object System.Windows.GridLength(16)
            $script:BottomDanmakuRow.Height = New-Object System.Windows.GridLength(138)
        } else {
            $script:TopDanmakuRow.Height = New-Object System.Windows.GridLength(138)
            $script:BottomDanmakuRow.Height = New-Object System.Windows.GridLength(16)
        }
        Sync-DanmakuHostPanel
    }

    # Symmetrically centered window Left (262px pill & 384px card share the exact same center X!)
    $targetWinLeft = $script:AnchorLeft - $script:PillOffsetInWindow
    $targetTop = $script:AnchorTop
    $script:BottomLiftedForExpand = $false

    if ($script:IsExpanded) {
        # Only nudge Left/Top if the 384px expanded card would actually clip a screen edge
        $cardLeftOnScreen = $targetWinLeft + $script:CardOffsetInWindow
        $minCardLeft = $wa.Left + 8.0
        $maxCardLeft = [Math]::Max($minCardLeft, $wa.Right - $script:CardWidth - 8.0)
        if ($cardLeftOnScreen -lt $minCardLeft) {
            $targetWinLeft = $minCardLeft - $script:CardOffsetInWindow
        } elseif ($cardLeftOnScreen -gt $maxCardLeft) {
            $targetWinLeft = $maxCardLeft - $script:CardOffsetInWindow
        }

        $cardH = if ($script:ExpandedCardBorder.ActualHeight -gt 60) { $script:ExpandedCardBorder.ActualHeight } else { 320.0 }
        $maxCardTop = [Math]::Max($wa.Top + 10.0, $wa.Bottom - $cardH - 10.0)
        if ($targetTop -gt $maxCardTop) {
            $targetTop = $maxCardTop
            $script:BottomLiftedForExpand = $true
        }
    }

    $topOffset = if ($script:DanmakuBelow) { 18.0 } else { 140.0 }
    $targetWinTop = $targetTop - $topOffset

    # Only touch Win32 Window.Left/Top when coordinates actually differ (eliminates expand/collapse jitter!)
    if ([Math]::Abs($script:Window.Left - $targetWinLeft) -gt 0.5) {
        $script:Window.Left = $targetWinLeft
    }
    if ([Math]::Abs($script:Window.Top - $targetWinTop) -gt 0.5) {
        $script:Window.Top = $targetWinTop
    }
}

function Get-EffectiveIsDark {
    if ($script:Prefs.theme -eq "dark") { return $true }
    if ($script:Prefs.theme -eq "light") { return $false }
    return (Get-SystemIsDarkTheme)
}

function Get-SkinDisplayName {
    param([string]$SkinName)
    switch ($SkinName) {
        "lumina"    { return "流光艺境" }
        "aegis"     { return "星舰战术" }
        "mochi"     { return "蜜糖蚁国" }
        "tactile"   { return "手账" }
        "cyber"     { return "荧光" }
        "tokusatsu" { return "光之巨人" }
        "meadow"    { return "青青草原" }
        "avengers"  { return "复仇者战术" }
        default     { return "毛玻璃" }
    }
}

function Apply-HudTheme {
    $isDark = Get-EffectiveIsDark
    $skinName = if ($script:Prefs.skin -in $script:HudSkins) { $script:Prefs.skin } else { "frosted" }
    $p = Get-ThemePalette -IsDark $isDark -Skin $skinName
    $script:Palette = $p

    $borderThick = New-Object System.Windows.Thickness($p.BorderThickness)
    $goalThick = New-Object System.Windows.Thickness($p.GoalBorderThickness)
    $shadowCol = [System.Windows.Media.ColorConverter]::ConvertFromString($p.ShadowColor)
    $progressGlow = if ($p.ContainsKey("EnergyColor")) { $p.EnergyColor.Color } else { [System.Windows.Media.ColorConverter]::ConvertFromString("#84CC16") }

    # Pill styling
    $script:PillBorder.Background = $p.PillBg
    $script:PillBorder.BorderBrush = $p.PillBorder
    $script:PillBorder.BorderThickness = $borderThick
    $script:PillBorder.CornerRadius = Get-HudCornerRadius $p "PillRadius" 18
    $script:PillShadow.Color = $shadowCol
    $script:PillShadow.BlurRadius = $p.ShadowBlur
    $script:PillShadow.ShadowDepth = $p.ShadowDepth
    $script:PillShadow.Opacity = $p.ShadowOpacity
    $script:PillCountText.Foreground = $p.TextPrimary
    $script:PillPctText.Foreground = $p.TextSecondary
    $script:PillBarTrack.Background = $p.TrackBg
    $script:PillBarFill.Background = $p.BarFill
    $pillTrackRadius = if ($skinName -in @("aegis", "avengers")) { 1.5 } else { 3.0 }
    $script:PillBarTrack.CornerRadius = New-Object System.Windows.CornerRadius($pillTrackRadius)
    $script:PillBarFill.CornerRadius = New-Object System.Windows.CornerRadius($pillTrackRadius)
    $script:PillBarGlow.Color = $progressGlow
    $script:PillDivider.Fill = $p.Divider
    $script:PillStatusText.Foreground = $p.TextPrimary

    # Expanded card styling
    $script:ExpandedCardBorder.Background = $p.CardBg
    $script:ExpandedCardBorder.BorderBrush = $p.CardBorder
    $script:ExpandedCardBorder.BorderThickness = $borderThick
    $script:ExpandedCardBorder.CornerRadius = Get-HudCornerRadius $p "CardRadius" 20
    $script:CardShadow.Color = $shadowCol
    $script:CardShadow.BlurRadius = $p.CardShadowBlur
    $script:CardShadow.ShadowDepth = $p.CardShadowDepth
    $script:CardShadow.Opacity = $p.ShadowOpacity

    $script:GoalCardBorder.Background = $p.GoalBg
    $script:GoalCardBorder.BorderBrush = $p.GoalBorder
    $script:GoalCardBorder.BorderThickness = $goalThick
    $script:GoalCardBorder.CornerRadius = Get-HudCornerRadius $p "InnerRadius" 14
    $script:GoalCardShadow.Color = $shadowCol
    $script:GoalCardShadow.Opacity = $p.GoalShadowOpacity
    $script:GoalCaptionText.Foreground = $p.TextMuted
    $script:GoalTasksText.Foreground = $p.TextPrimary
    $script:GoalPctPill.Background = $p.PctPillBg
    $script:GoalPctPill.CornerRadius = Get-HudCornerRadius $p "ControlRadius" 10
    $script:GoalStatusPill.CornerRadius = $script:GoalPctPill.CornerRadius
    $script:GoalPctText.Foreground = $p.PctPillFg
    $script:GoalBarTrack.Background = $p.TrackBg
    $script:GoalBarFill.Background = $p.BarFill
    $goalTrackRadius = if ($skinName -in @("aegis", "avengers")) { 2.0 } else { 4.0 }
    $script:GoalBarTrack.CornerRadius = New-Object System.Windows.CornerRadius($goalTrackRadius)
    $script:GoalBarFill.CornerRadius = New-Object System.Windows.CornerRadius($goalTrackRadius)
    $script:GoalBarGlow.Color = $progressGlow
    $script:FollowTitleText.Foreground = $p.TextSecondary
    $script:FollowChevronText.Foreground = $p.TextMuted

    $script:ColonyPickerBorder.Background = $p.PickerBg
    $script:ColonyPickerBorder.BorderBrush = $p.PickerBorder
    $script:ColonyPickerBorder.CornerRadius = Get-HudCornerRadius $p "InnerRadius" 10

    $script:AntsSectionHeader.Foreground = $p.TextPrimary
    $script:ConnectionHintText.Foreground = $p.TextMuted

    $script:FooterDivider.Background = $p.Divider
    $script:FooterAgDot.Fill = $p.AgColor
    $script:FooterAgText.Foreground = $p.TextPrimary
    $script:FooterCodexDot.Fill = $p.CodexColor
    $script:FooterCodexText.Foreground = $p.TextPrimary
    $script:FooterDshDot.Fill = $p.DshColor
    $script:FooterDshText.Foreground = $p.TextPrimary
    $script:FooterTotalTokText.Foreground = $p.TextSecondary

    # Toolbar buttons
    foreach ($pair in @(
        @($script:BtnSkin, $script:IconSkin),
        @($script:BtnTheme, $script:IconTheme),
        @($script:BtnOpenBoard, $script:IconOpenBoard),
        @($script:BtnRefresh, $script:IconRefresh),
        @($script:BtnClose, $script:IconClose)
    )) {
        $pair[0].Background = $p.IconBtnBg
        $pair[0].BorderBrush = $p.IconBtnBorder
        $pair[1].Fill = $p.IconBtnFg
    }
    $skinIndex = [Array]::IndexOf($script:HudSkins, $skinName.ToLowerInvariant())
    $nextSkin = $script:HudSkins[($skinIndex + 1) % $script:HudSkins.Length]
    $skinLabel = "当前皮肤：$(Get-SkinDisplayName $skinName) · 切换到$(Get-SkinDisplayName $nextSkin)"
    $script:BtnSkin.ToolTip = $skinLabel
    [System.Windows.Automation.AutomationProperties]::SetName($script:BtnSkin, $skinLabel)

    Update-ToolbarToggleVisuals
    if ($null -ne $script:LatestState) {
        Render-HudState -State $script:LatestState
    } else {
        Update-ProgressTicks -Ticks $script:PillTicks -Pct 0
        Update-ProgressTicks -Ticks $script:GoalTicks -Pct 0
    }
    Reapply-DanmakuThemes
}

function Update-ToolbarToggleVisuals {
    $p = $script:Palette
    if ($script:Prefs.followMode -eq "auto") {
        $script:BtnFollow.Background = $p.FollowOnBg
        $script:BtnFollow.BorderBrush = $p.FollowOnBorder
        $script:BtnFollowText.Foreground = $p.FollowOnFg
        $script:BtnFollowText.Text = "自动跟随"
    } else {
        $script:BtnFollow.Background = $p.FollowOffBg
        $script:BtnFollow.BorderBrush = $p.FollowOffBorder
        $script:BtnFollowText.Foreground = $p.FollowOffFg
        $script:BtnFollowText.Text = "手动锁定"
    }

    $script:BtnDanmaku.Background = $p.DanmakuBtnBg
    $script:BtnDanmaku.BorderBrush = $p.DanmakuBtnBorder
    $script:BtnDanmakuText.Foreground = $p.DanmakuBtnFg
    switch ($script:Prefs.danmakuMode) {
        "all" {
            $script:BtnDanmakuText.Text = "弹幕: 开"
            $script:BtnDanmakuDot.Fill = if ($p.ContainsKey("EnergyColor")) { $p.TickFilled } else { ConvertTo-Brush "#84CC16" }
        }
        "alerts" {
            $script:BtnDanmakuText.Text = "弹幕: 仅异常"
            $script:BtnDanmakuDot.Fill = if ($p.ContainsKey("EnergyColor")) { $p.WarnColor } else { ConvertTo-Brush "#F59E0B" }
        }
        default {
            $script:BtnDanmakuText.Text = "弹幕: 关"
            $script:BtnDanmakuDot.Fill = ConvertTo-Brush "#94A3B8"
        }
    }

    if ($script:Prefs.pinned) {
        $script:BtnPin.Background = $p.IconBtnActiveBg
        $script:BtnPin.BorderBrush = $p.IconBtnActiveBorder
        $script:IconPin.Fill = $p.IconBtnActiveFg
        $script:BtnPin.ToolTip = "已锁定常展 (点击取消锁定)"
    } else {
        $script:BtnPin.Background = $p.IconBtnBg
        $script:BtnPin.BorderBrush = $p.IconBtnBorder
        $script:IconPin.Fill = $p.IconBtnFg
        $script:BtnPin.ToolTip = "锁定常展 (悬停展开，移开自动收起)"
    }
}

function Update-ProgressTicks {
    param($Ticks, [int]$Pct)
    $count = $Ticks.Count
    if ($count -le 0) { return }
    $p = $script:Palette
    for ($i = 0; $i -lt $count; $i++) {
        $threshold = (($i + 0.5) / $count) * 100.0
        $Ticks[$i].Fill = if ($Pct -ge $threshold) { $p.TickFilled } else { $p.TickEmpty }
    }
}

function Expand-HudCard {
    param([bool]$Animate = $true)
    if ($script:IsExpanded -and $script:ExpandedCardBorder.Visibility -eq "Visible" -and $null -eq $script:PendingCollapseHideAtUtc) { return }
    $now = [DateTime]::UtcNow
    $script:IsExpanded = $true
    $script:TransitionGen++
    $script:HoverEnterAtUtc = $null
    $script:HoverLeaveAtUtc = $null
    $script:PendingCollapseHideAtUtc = $null

    $script:ExpandedCardBorder.Visibility = "Visible"
    $script:ExpandedCardBorder.IsHitTestVisible = $true
    Update-WindowPosition -SnapEdges $false

    if ($Animate) {
        $script:TransitionUntilUtc = $now.AddMilliseconds(235)
        $script:PendingPillHideAtUtc = $now.AddMilliseconds(115)
        $script:PillBorder.IsHitTestVisible = $false

        $ease = New-Object System.Windows.Media.Animation.CubicEase
        $ease.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut

        # Smooth 110ms cross-fade out on collapsed pill
        $pillDur = New-Object System.Windows.Duration([TimeSpan]::FromMilliseconds(110))
        $pillFade = New-Object System.Windows.Media.Animation.DoubleAnimation(0.0, $pillDur)
        $pillFade.EasingFunction = $ease
        $script:PillBorder.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $pillFade)
        $pillStretch = New-Object System.Windows.Media.Animation.DoubleAnimation(1.06, $pillDur)
        $pillStretch.EasingFunction = $ease
        $script:PillScaleTransform.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $pillStretch)

        # Silky 220ms downward morph in on expanded card (Opacity + Scale + TranslateY)
        $cardDur = New-Object System.Windows.Duration([TimeSpan]::FromMilliseconds(220))
        $opAnim = New-Object System.Windows.Media.Animation.DoubleAnimation(0.0, 1.0, $cardDur)
        $opAnim.EasingFunction = $ease
        $script:ExpandedCardBorder.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $opAnim)

        $scAnim = New-Object System.Windows.Media.Animation.DoubleAnimation(0.94, 1.0, $cardDur)
        $scAnim.EasingFunction = $ease
        $script:CardScaleTransform.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $scAnim)
        $script:CardScaleTransform.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $scAnim)

        $startY = if ($script:BottomLiftedForExpand) { 6.0 } else { -6.0 }
        $yAnim = New-Object System.Windows.Media.Animation.DoubleAnimation($startY, 0.0, $cardDur)
        $yAnim.EasingFunction = $ease
        $script:CardTranslateTransform.BeginAnimation([System.Windows.Media.TranslateTransform]::YProperty, $yAnim)

        if ($script:MainTimer.Interval.TotalMilliseconds -gt 40) {
            $script:MainTimer.Interval = [TimeSpan]::FromMilliseconds(40)
        }
    } else {
        $script:PendingPillHideAtUtc = $null
        $script:TransitionUntilUtc = [DateTime]::MinValue
        $script:PillBorder.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $null)
        $script:PillScaleTransform.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $null)
        $script:PillBorder.Visibility = "Collapsed"
        $script:PillBorder.Opacity = 1.0
        $script:PillScaleTransform.ScaleX = 1.0
        $script:ExpandedCardBorder.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $null)
        $script:CardScaleTransform.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $null)
        $script:CardScaleTransform.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $null)
        $script:CardTranslateTransform.BeginAnimation([System.Windows.Media.TranslateTransform]::YProperty, $null)
        $script:ExpandedCardBorder.Opacity = 1.0
        $script:CardScaleTransform.ScaleX = 1.0
        $script:CardScaleTransform.ScaleY = 1.0
        $script:CardTranslateTransform.Y = 0.0
    }
}

function Collapse-HudCard {
    if ($script:Prefs.pinned -or $script:ColonyPickerOpen) { return }
    if (-not $script:IsExpanded -and $script:PillBorder.Visibility -eq "Visible" -and $script:ExpandedCardBorder.Visibility -eq "Collapsed") { return }
    $now = [DateTime]::UtcNow
    $script:IsExpanded = $false
    $script:TransitionGen++
    $script:HoverEnterAtUtc = $null
    $script:HoverLeaveAtUtc = $null
    $script:PendingPillHideAtUtc = $null

    $script:TransitionUntilUtc = $now.AddMilliseconds(185)
    $script:PendingCollapseHideAtUtc = $now.AddMilliseconds(175)
    $script:ExpandedCardBorder.IsHitTestVisible = $false

    $ease = New-Object System.Windows.Media.Animation.CubicEase
    $ease.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut
    $colDur = New-Object System.Windows.Duration([TimeSpan]::FromMilliseconds(170))
    $fadeOutDur = New-Object System.Windows.Duration([TimeSpan]::FromMilliseconds(150))

    # Cross-fade pill cleanly back in
    $script:PillBorder.Visibility = "Visible"
    $script:PillBorder.IsHitTestVisible = $true
    $pillOp = New-Object System.Windows.Media.Animation.DoubleAnimation(0.0, 1.0, $colDur)
    $pillOp.EasingFunction = $ease
    $script:PillBorder.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $pillOp)
    $pillSc = New-Object System.Windows.Media.Animation.DoubleAnimation(1.04, 1.0, $colDur)
    $pillSc.EasingFunction = $ease
    $script:PillScaleTransform.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $pillSc)

    # Smooth 170ms retract on expanded card
    $cardOp = New-Object System.Windows.Media.Animation.DoubleAnimation(0.0, $fadeOutDur)
    $cardOp.EasingFunction = $ease
    $script:ExpandedCardBorder.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $cardOp)

    $cardSc = New-Object System.Windows.Media.Animation.DoubleAnimation(0.94, $colDur)
    $cardSc.EasingFunction = $ease
    $script:CardScaleTransform.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleXProperty, $cardSc)
    $script:CardScaleTransform.BeginAnimation([System.Windows.Media.ScaleTransform]::ScaleYProperty, $cardSc)

    $endY = if ($script:BottomLiftedForExpand) { 6.0 } else { -6.0 }
    $cardY = New-Object System.Windows.Media.Animation.DoubleAnimation($endY, $colDur)
    $cardY.EasingFunction = $ease
    $script:CardTranslateTransform.BeginAnimation([System.Windows.Media.TranslateTransform]::YProperty, $cardY)

    if ($script:MainTimer.Interval.TotalMilliseconds -gt 40) {
        $script:MainTimer.Interval = [TimeSpan]::FromMilliseconds(40)
    }
}

# ==============================================================================
# 12. Danmaku Floating Ribbons Renderer
# ==============================================================================
function Get-DanmakuColors {
    param([string]$Tone)
    $p = $script:Palette
    switch ($Tone) {
        "codex" { return @{ Bg = $p.DanmakuCodexBg; Border = $p.DanmakuCodexBorder; Fg = $p.DanmakuFg } }
        "dsh"   { return @{ Bg = $p.DanmakuDshBg; Border = $p.DanmakuDshBorder; Fg = $p.DanmakuFg } }
        "done"  { return @{ Bg = $p.DanmakuDoneBg; Border = $p.DanmakuDoneBorder; Fg = $p.DanmakuFg } }
        "error" { return @{ Bg = $p.DanmakuErrorBg; Border = $p.DanmakuErrorBorder; Fg = $p.DanmakuFg } }
        "warn"  { return @{ Bg = $p.DanmakuWarnBg; Border = $p.DanmakuWarnBorder; Fg = $p.DanmakuFg } }
        default { return @{ Bg = $p.DanmakuNativeBg; Border = $p.DanmakuNativeBorder; Fg = $p.DanmakuFg } }
    }
}

function Get-ActiveDanmakuHost {
    if ($script:DanmakuBelow) { return $script:BottomDanmakuPanel }
    return $script:TopDanmakuPanel
}

function Sync-DanmakuHostPanel {
    $target = Get-ActiveDanmakuHost
    $other = if ($script:DanmakuBelow) { $script:TopDanmakuPanel } else { $script:BottomDanmakuPanel }
    $items = @($other.Children)
    foreach ($el in $items) {
        $other.Children.Remove($el)
        [void]$target.Children.Add($el)
    }
}

function Reapply-DanmakuThemes {
    $p = $script:Palette
    $bt = New-Object System.Windows.Thickness($p.BorderThickness)
    $shCol = [System.Windows.Media.ColorConverter]::ConvertFromString($p.ShadowColor)
    foreach ($d in $script:ActiveDanmakus) {
        $colors = Get-DanmakuColors $d.Tone
        $d.Border.Background = $colors.Bg
        $d.Border.BorderBrush = $colors.Border
        $d.Border.BorderThickness = $bt
        $d.Border.CornerRadius = Get-HudCornerRadius $p "DanmakuRadius" 15
        $d.TextBlock.Foreground = $colors.Fg
        if ($d.Border.Effect -is [System.Windows.Media.Effects.DropShadowEffect]) {
            $d.Border.Effect.Color = $shCol
            $d.Border.Effect.BlurRadius = if ($p.ShadowBlur -eq 0.0) { 0.0 } else { 12.0 }
            $d.Border.Effect.ShadowDepth = if ($p.ShadowBlur -eq 0.0) { 2.5 } else { 3.0 }
            $d.Border.Effect.Opacity = if ($p.ShadowBlur -eq 0.0) { 0.95 } elseif ($p.IsDark) { 0.45 } else { 0.16 }
        }
    }
}

function Remove-DanmakuItem {
    param($Item)
    if ($null -eq $Item) { return }
    try {
        $parent = $Item.Border.Parent
        if ($null -ne $parent) { $parent.Children.Remove($Item.Border) }
    } catch { }
    [void]$script:ActiveDanmakus.Remove($Item)
}

function Clear-AllDanmakus {
    $script:TopDanmakuPanel.Children.Clear()
    $script:BottomDanmakuPanel.Children.Clear()
    $script:ActiveDanmakus.Clear()
}

function Add-DanmakuRibbon {
    param($Ev)
    if ($null -eq $Ev) { return }
    if ($script:Prefs.danmakuMode -eq "off") { return }

    # Enforce max 3 visible ribbons
    while ($script:ActiveDanmakus.Count -ge 3) {
        Remove-DanmakuItem $script:ActiveDanmakus[0]
    }

    $p = $script:Palette
    $colors = Get-DanmakuColors $Ev.Tone
    $border = New-Object System.Windows.Controls.Border
    $border.CornerRadius = Get-HudCornerRadius $p "DanmakuRadius" 15
    $border.BorderThickness = New-Object System.Windows.Thickness($p.BorderThickness)
    $border.Padding = New-Object System.Windows.Thickness(12, 5, 12, 5)
    $border.Background = $colors.Bg
    $border.BorderBrush = $colors.Border
    $border.MaxWidth = 376
    $border.IsHitTestVisible = [bool]$Ev.Clickable

    # Organic horizontal stagger like the design mockups
    $stagger = $script:DanmakuStaggerIndex % 3
    $script:DanmakuStaggerIndex++
    if ($stagger -eq 0) {
        $border.HorizontalAlignment = "Left"
        $border.Margin = New-Object System.Windows.Thickness(8, 3, 24, 3)
    } elseif ($stagger -eq 1) {
        $border.HorizontalAlignment = "Right"
        $border.Margin = New-Object System.Windows.Thickness(24, 3, 8, 3)
    } else {
        $border.HorizontalAlignment = "Center"
        $border.Margin = New-Object System.Windows.Thickness(12, 3, 12, 3)
    }

    $shadow = New-Object System.Windows.Media.Effects.DropShadowEffect
    $shadow.Color = [System.Windows.Media.ColorConverter]::ConvertFromString($p.ShadowColor)
    $shadow.BlurRadius = if ($p.ShadowBlur -eq 0.0) { 0.0 } else { 12.0 }
    $shadow.ShadowDepth = if ($p.ShadowBlur -eq 0.0) { 2.5 } else { 3.0 }
    $shadow.Opacity = if ($p.ShadowBlur -eq 0.0) { 0.95 } elseif ($p.IsDark) { 0.45 } else { 0.16 }
    $border.Effect = $shadow

    $tb = New-Object System.Windows.Controls.TextBlock
    $tb.Text = $Ev.Text
    $tb.FontSize = 11.5
    $tb.FontWeight = "SemiBold"
    $tb.Foreground = $colors.Fg
    $tb.TextTrimming = "CharacterEllipsis"
    $border.Child = $tb

    $item = [pscustomobject]@{
        Border    = $border
        TextBlock = $tb
        Tone      = $Ev.Tone
        TargetAnt = $Ev.TargetAnt
        ExpiresAt = [DateTime]::UtcNow.AddMilliseconds([int]$Ev.TtlMs)
        FadingOut = $false
    }

    if ($Ev.Clickable) {
        $border.Cursor = [System.Windows.Input.Cursors]::Hand
        $border.Tag = $item
        $border.Add_MouseLeftButtonUp({
            param($sender, $e)
            $e.Handled = $true
            $clicked = $sender.Tag
            if ($clicked -and $clicked.TargetAnt) {
                $script:HighlightedAntName = $clicked.TargetAnt
                $script:HighlightUntilUtc = [DateTime]::UtcNow.AddSeconds(3.5)
            }
            Expand-HudCard -Animate $true
            if ($null -ne $script:LatestState) { Render-HudState -State $script:LatestState }
            Remove-DanmakuItem $clicked
        })
    }

    $hostPanel = Get-ActiveDanmakuHost
    [void]$hostPanel.Children.Add($border)
    [void]$script:ActiveDanmakus.Add($item)

    # Smooth slide + fade in animation
    $tt = New-Object System.Windows.Media.TranslateTransform
    $border.RenderTransform = $tt
    $ease = New-Object System.Windows.Media.Animation.CubicEase
    $ease.EasingMode = [System.Windows.Media.Animation.EasingMode]::EaseOut
    $dur = New-Object System.Windows.Duration([TimeSpan]::FromMilliseconds(220))

    $opAnim = New-Object System.Windows.Media.Animation.DoubleAnimation(0.0, 1.0, $dur)
    $opAnim.EasingFunction = $ease
    $border.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $opAnim)

    $fromY = if ($script:DanmakuBelow) { -10.0 } else { 10.0 }
    $yAnim = New-Object System.Windows.Media.Animation.DoubleAnimation($fromY, 0.0, $dur)
    $yAnim.EasingFunction = $ease
    $tt.BeginAnimation([System.Windows.Media.TranslateTransform]::YProperty, $yAnim)
}

function Update-DanmakuLifecycle {
    $now = [DateTime]::UtcNow
    $toRemove = @()
    foreach ($item in $script:ActiveDanmakus) {
        $remMs = ($item.ExpiresAt - $now).TotalMilliseconds
        if ($remMs -le 0) {
            $toRemove += $item
        } elseif ($remMs -le 320 -and -not $item.FadingOut) {
            $item.FadingOut = $true
            $dur = New-Object System.Windows.Duration([TimeSpan]::FromMilliseconds(280))
            $fade = New-Object System.Windows.Media.Animation.DoubleAnimation(1.0, 0.0, $dur)
            $item.Border.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $fade)
        }
    }
    foreach ($rm in $toRemove) {
        Remove-DanmakuItem $rm
    }
}

# ==============================================================================
# 13. HUD State Rendering (Pill + Expanded Card + Ants List + Footer)
# ==============================================================================
function Set-StatusBadgeStyle {
    param([string]$Kind, [string]$Label)
    $isDark = $script:Palette.IsDark
    $script:GoalStatusText.Text = $Label
    $p = $script:Palette
    if ($p.ContainsKey("EnergyColor")) {
        $script:GoalStatusPill.Background = if ($Kind -eq "error") { $p.RowBgError } else { $p.PctPillBg }
        $script:GoalStatusPill.BorderBrush = switch ($Kind) {
            { $_ -in @("working", "done") } { $p.CodexColor }
            "error"   { $p.ErrorColor }
            "confirm" { $p.DanmakuWarnBorder }
            default   { $p.GoalBorder }
        }
        $script:GoalStatusText.Foreground = switch ($Kind) {
            { $_ -in @("working", "done") } { $p.CodexColor }
            "error"   { $p.ErrorColor }
            "confirm" { $p.WarnColor }
            default   { $p.TextMuted }
        }
        return
    }
    switch ($Kind) {
        "working" {
            $script:GoalStatusPill.Background = ConvertTo-Brush $(if ($isDark) { "#2410B981" } else { "#DCFCE7" })
            $script:GoalStatusPill.BorderBrush = ConvertTo-Brush $(if ($isDark) { "#6634D399" } else { "#86EFAC" })
            $script:GoalStatusText.Foreground = ConvertTo-Brush $(if ($isDark) { "#34D399" } else { "#15803D" })
        }
        "error" {
            $script:GoalStatusPill.Background = ConvertTo-Brush $(if ($isDark) { "#28EF4444" } else { "#FEE2E2" })
            $script:GoalStatusPill.BorderBrush = ConvertTo-Brush $(if ($isDark) { "#77F87171" } else { "#FCA5A5" })
            $script:GoalStatusText.Foreground = ConvertTo-Brush $(if ($isDark) { "#F87171" } else { "#DC2626" })
        }
        "confirm" {
            $script:GoalStatusPill.Background = ConvertTo-Brush $(if ($isDark) { "#28F59E0B" } else { "#FEF3C7" })
            $script:GoalStatusPill.BorderBrush = ConvertTo-Brush $(if ($isDark) { "#77FBBF24" } else { "#FCD34D" })
            $script:GoalStatusText.Foreground = ConvertTo-Brush $(if ($isDark) { "#FBBF24" } else { "#B45309" })
        }
        "done" {
            $script:GoalStatusPill.Background = ConvertTo-Brush $(if ($isDark) { "#2410B981" } else { "#D1FAE5" })
            $script:GoalStatusPill.BorderBrush = ConvertTo-Brush $(if ($isDark) { "#6634D399" } else { "#6EE7B7" })
            $script:GoalStatusText.Foreground = ConvertTo-Brush $(if ($isDark) { "#34D399" } else { "#047857" })
        }
        default {
            $script:GoalStatusPill.Background = ConvertTo-Brush $(if ($isDark) { "#2464748B" } else { "#E2E8F0" })
            $script:GoalStatusPill.BorderBrush = ConvertTo-Brush $(if ($isDark) { "#4494A3B8" } else { "#CBD5E1" })
            $script:GoalStatusText.Foreground = ConvertTo-Brush $(if ($isDark) { "#94A3B8" } else { "#475569" })
        }
    }
}

function Get-AntElapsedText {
    param($Ant, [string]$NormState, [double]$ServerTimeMs)
    if ($NormState -eq "error") { return "出错" }
    if ($NormState -eq "queued") { return "排队" }
    if ($NormState -eq "done") {
        $dms = [double](Get-PropValue $Ant "last_duration_ms" 0)
        if ($dms -ge 1000) { return (Format-DurationShort ($dms / 1000.0)) }
        return "完成"
    }
    if ($NormState -eq "working") {
        $name = [string](Get-PropValue $Ant "name" "")
        $upd = [double](Get-PropValue $Ant "updated_at" 0)
        $nowMs = if ($ServerTimeMs -gt 0) { $ServerTimeMs } else { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
        if ($script:DiffTracker.WorkingStartedAtUtc.ContainsKey($name)) {
            $localSec = ([DateTime]::UtcNow - $script:DiffTracker.WorkingStartedAtUtc[$name]).TotalSeconds
            if ($upd -gt 0 -and $upd -le $nowMs) {
                $srvSec = ($nowMs - $upd) / 1000.0
                # Use server elapsed if reasonable (< 24h), otherwise local timer
                if ($srvSec -ge 0 -and $srvSec -lt 86400) {
                    return (Format-DurationShort ([Math]::Max($srvSec, $localSec)))
                }
            }
            return (Format-DurationShort $localSec)
        }
        if ($upd -gt 0 -and $upd -le $nowMs) {
            return (Format-DurationShort (($nowMs - $upd) / 1000.0))
        }
        return "0s"
    }
    return "待机"
}

function New-AntRowElement {
    param($Ant, $Tasks, [double]$ServerTimeMs)
    $p = $script:Palette
    $name = [string](Get-PropValue $Ant "name" "")
    $state = Get-NormalizedAntState ([string](Get-PropValue $Ant "state" ""))
    $eng = Get-AntEngineKind $Ant
    $modelShort = Get-ShortModelName ([string](Get-PropValue $Ant "model" "")) $eng
    $expertTitle = Get-AntExpertTitle $Ant
    $taskTitle = Get-AntTaskTitle $name $Tasks ([string](Get-PropValue $Ant "role" ""))
    if ($state -eq "error") {
        $errMsg = [string](Get-PropValue $Ant "last_error" "")
        if ($errMsg.Trim()) { $taskTitle = $errMsg.Trim() }
    }
    $rightLabel = Get-AntElapsedText $Ant $state $ServerTimeMs

    $isHighlighted = ($script:HighlightedAntName -eq $name -and [DateTime]::UtcNow -lt $script:HighlightUntilUtc)

    # Engine colors
    $dotColor = $p.AgColor
    $badgeBg = $p.BadgeNativeBg
    $rowBg = $p.RowBgNative
    if ($state -eq "error") {
        $dotColor = $p.ErrorColor
        $badgeBg = $p.BadgeErrorBg
        $rowBg = $p.RowBgError
    } elseif ($state -eq "done") {
        $dotColor = if ($eng -eq "codex") { $p.CodexColor } elseif ($eng -eq "dsh") { $p.DshColor } else { $p.AgColor }
        $badgeBg = $p.BadgeDoneBg
        $rowBg = $p.RowBgDone
    } elseif ($eng -eq "codex") {
        $dotColor = $p.CodexColor
        $badgeBg = $p.BadgeCodexBg
        $rowBg = $p.RowBgCodex
    } elseif ($eng -eq "dsh") {
        $dotColor = $p.DshColor
        $badgeBg = $p.BadgeDshBg
        $rowBg = $p.RowBgDsh
    }

    $rowBorder = New-Object System.Windows.Controls.Border
    $rowBorder.CornerRadius = Get-HudCornerRadius $p "ControlRadius" 10
    $rowBorder.Padding = New-Object System.Windows.Thickness(8, 5, 9, 5)
    $rowBorder.Margin = New-Object System.Windows.Thickness(0, 2, 0, 2)
    $rowBorder.Background = $rowBg
    $rowBorder.BorderThickness = New-Object System.Windows.Thickness($(if ($isHighlighted) { 1.4 } else { 0 }))
    if ($isHighlighted) {
        $rowBorder.BorderBrush = $p.RowHighlightBorder
    }

    $grid = New-Object System.Windows.Controls.Grid
    $c0 = New-Object System.Windows.Controls.ColumnDefinition; $c0.Width = [System.Windows.GridLength]::Auto
    $c1 = New-Object System.Windows.Controls.ColumnDefinition; $c1.Width = [System.Windows.GridLength]::Auto
    $c2 = New-Object System.Windows.Controls.ColumnDefinition; $c2.Width = [System.Windows.GridLength]::Auto
    $c3 = New-Object System.Windows.Controls.ColumnDefinition; $c3.Width = New-Object System.Windows.GridLength(1, [System.Windows.GridUnitType]::Star)
    $c4 = New-Object System.Windows.Controls.ColumnDefinition; $c4.Width = [System.Windows.GridLength]::Auto
    [void]$grid.ColumnDefinitions.Add($c0)
    [void]$grid.ColumnDefinitions.Add($c1)
    [void]$grid.ColumnDefinitions.Add($c2)
    [void]$grid.ColumnDefinitions.Add($c3)
    [void]$grid.ColumnDefinitions.Add($c4)

    # Status/Engine Dot
    $dot = New-Object System.Windows.Shapes.Ellipse
    $dot.Width = 8.5
    $dot.Height = 8.5
    $dot.Fill = $dotColor
    $dot.VerticalAlignment = "Center"
    $dot.Margin = New-Object System.Windows.Thickness(0, 0, 7, 0)
    if ($state -eq "working" -or $state -eq "error") {
        $glow = New-Object System.Windows.Media.Effects.DropShadowEffect
        $glow.Color = $dotColor.Color
        $glow.BlurRadius = 7
        $glow.ShadowDepth = 0
        $glow.Opacity = 0.85
        $dot.Effect = $glow
    }
    [System.Windows.Controls.Grid]::SetColumn($dot, 0)
    [void]$grid.Children.Add($dot)

    # @name
    $nameTb = New-Object System.Windows.Controls.TextBlock
    $nameTb.Text = "@$name"
    $nameTb.FontSize = 11.5
    $nameTb.FontWeight = "Bold"
    $nameTb.Foreground = $p.TextPrimary
    $nameTb.VerticalAlignment = "Center"
    $nameTb.Margin = New-Object System.Windows.Thickness(0, 0, 6, 0)
    [System.Windows.Controls.Grid]::SetColumn($nameTb, 1)
    [void]$grid.Children.Add($nameTb)

    # Model Pill + compact Expert Title badge
    $pillStack = New-Object System.Windows.Controls.StackPanel
    $pillStack.Orientation = "Horizontal"
    $pillStack.VerticalAlignment = "Center"
    $pillStack.Margin = New-Object System.Windows.Thickness(0, 0, 7, 0)

    $pill = New-Object System.Windows.Controls.Border
    $pill.CornerRadius = Get-HudCornerRadius $p "ControlRadius" 8
    $pill.Padding = New-Object System.Windows.Thickness(6, 1.5, 6, 1.5)
    $pill.Background = $badgeBg
    $pill.VerticalAlignment = "Center"
    $pill.Margin = New-Object System.Windows.Thickness(0, 0, 4, 0)
    $pillTb = New-Object System.Windows.Controls.TextBlock
    $pillTb.Text = $modelShort
    $pillTb.FontSize = 10
    $pillTb.FontWeight = "SemiBold"
    $pillTb.Foreground = $p.BadgeFg
    $pill.Child = $pillTb
    [void]$pillStack.Children.Add($pill)

    if ($expertTitle) {
        $expBadge = New-Object System.Windows.Controls.Border
        $expBadge.CornerRadius = Get-HudCornerRadius $p "ControlRadius" 7
        $expBadge.Padding = New-Object System.Windows.Thickness(4, 1, 4, 1)
        $expBadge.Background = $p.RowBgDone
        $expBadge.VerticalAlignment = "Center"
        $expBadge.MaxWidth = 68
        $expBadge.ToolTip = $expertTitle
        $expTb = New-Object System.Windows.Controls.TextBlock
        $expTb.Text = $expertTitle
        $expTb.FontSize = 9.5
        $expTb.FontWeight = "SemiBold"
        $expTb.Foreground = $p.TextSecondary
        $expTb.TextTrimming = "CharacterEllipsis"
        $expBadge.Child = $expTb
        [void]$pillStack.Children.Add($expBadge)
    }

    [System.Windows.Controls.Grid]::SetColumn($pillStack, 2)
    [void]$grid.Children.Add($pillStack)

    # Task Title / Live Activity Summary
    $actInfo = Format-AntActivityDisplay -Ant $Ant -NormState $state -TaskTitle $taskTitle -ServerTimeMs $ServerTimeMs
    $taskTb = New-Object System.Windows.Controls.TextBlock
    $taskTb.Text = $actInfo.Display
    $taskTb.FontSize = 11.5
    $taskTb.Foreground = if ($state -eq "error") { $p.ErrorColor } else { $p.TextPrimary }
    $taskTb.Opacity = if ($state -eq "done") { 0.78 } else { 0.95 }
    $taskTb.TextTrimming = "CharacterEllipsis"
    $taskTb.VerticalAlignment = "Center"
    $taskTb.Margin = New-Object System.Windows.Thickness(0, 0, 8, 0)
    $taskTb.ToolTip = if ($expertTitle) { "$expertTitle · $($actInfo.ToolTip)" } else { $actInfo.ToolTip }
    [System.Windows.Controls.Grid]::SetColumn($taskTb, 3)
    [void]$grid.Children.Add($taskTb)

    # Right Timer / Status
    $timeTb = New-Object System.Windows.Controls.TextBlock
    $timeTb.Text = $rightLabel
    $timeTb.FontSize = 11
    $timeTb.FontWeight = if ($state -eq "error") { "Bold" } else { "SemiBold" }
    $timeTb.Foreground = if ($state -eq "error") { $p.ErrorColor } elseif ($state -eq "queued") { $p.TextMuted } else { $p.TextSecondary }
    $timeTb.VerticalAlignment = "Center"
    $timeTb.Tag = [pscustomobject]@{ Ant = $Ant; State = $state }
    [System.Windows.Controls.Grid]::SetColumn($timeTb, 4)
    [void]$grid.Children.Add($timeTb)

    $rowBorder.Child = $grid
    return $rowBorder
}

function Render-ColonyPicker {
    param($State)
    $script:ColonyPickerList.Children.Clear()
    $p = $script:Palette

    $addOption = {
        param([string]$Label, [string]$SubLabel, [bool]$IsSelected, [string]$ColId, [string]$DotHex)
        $btn = New-Object System.Windows.Controls.Border
        $btn.CornerRadius = Get-HudCornerRadius $p "ControlRadius" 7
        $btn.Padding = New-Object System.Windows.Thickness(8, 5, 8, 5)
        $btn.Margin = New-Object System.Windows.Thickness(0, 1, 0, 1)
        $btn.Cursor = [System.Windows.Input.Cursors]::Hand
        $btn.Background = if ($IsSelected) { $p.PickerItemHover } else { ConvertTo-Brush "#00FFFFFF" }
        $btn.Tag = $ColId

        $g = New-Object System.Windows.Controls.Grid
        $c0 = New-Object System.Windows.Controls.ColumnDefinition; $c0.Width = [System.Windows.GridLength]::Auto
        $c1 = New-Object System.Windows.Controls.ColumnDefinition; $c1.Width = New-Object System.Windows.GridLength(1, [System.Windows.GridUnitType]::Star)
        $c2 = New-Object System.Windows.Controls.ColumnDefinition; $c2.Width = [System.Windows.GridLength]::Auto
        [void]$g.ColumnDefinitions.Add($c0); [void]$g.ColumnDefinitions.Add($c1); [void]$g.ColumnDefinitions.Add($c2)

        $dot = New-Object System.Windows.Shapes.Ellipse
        $dot.Width = 7; $dot.Height = 7; $dot.VerticalAlignment = "Center"
        $dot.Margin = New-Object System.Windows.Thickness(0, 0, 6, 0)
        $dot.Fill = ConvertTo-Brush $DotHex
        [System.Windows.Controls.Grid]::SetColumn($dot, 0)
        [void]$g.Children.Add($dot)

        $t1 = New-Object System.Windows.Controls.TextBlock
        $t1.Text = $Label
        $t1.FontSize = 11
        $t1.FontWeight = if ($IsSelected) { "Bold" } else { "Normal" }
        $t1.Foreground = $p.TextPrimary
        $t1.TextTrimming = "CharacterEllipsis"
        [System.Windows.Controls.Grid]::SetColumn($t1, 1)
        [void]$g.Children.Add($t1)

        if ($SubLabel) {
            $t2 = New-Object System.Windows.Controls.TextBlock
            $t2.Text = $SubLabel
            $t2.FontSize = 10
            $t2.Foreground = $p.TextMuted
            $t2.Margin = New-Object System.Windows.Thickness(6, 0, 0, 0)
            [System.Windows.Controls.Grid]::SetColumn($t2, 2)
            [void]$g.Children.Add($t2)
        }

        $btn.Child = $g
        $btn.Add_MouseLeftButtonUp({
            param($sender, $e)
            $e.Handled = $true
            $pickedId = [string]$sender.Tag
            if (-not $pickedId) {
                $script:Prefs.followMode = "auto"
                $script:Prefs.lockedColonyId = ""
            } else {
                $script:Prefs.followMode = "locked"
                $script:Prefs.lockedColonyId = $pickedId
            }
            Save-HudPrefs -Prefs $script:Prefs
            $script:ColonyPickerOpen = $false
            $script:ColonyPickerBorder.Visibility = "Collapsed"
            $script:FollowChevronText.Text = "▾"
            Update-ToolbarToggleVisuals
            $script:NextPollAtUtc = [DateTime]::UtcNow
        })
        [void]$script:ColonyPickerList.Children.Add($btn)
    }

    & $addOption "自动跟随最新活跃蚁群" "AUTO" ($script:Prefs.followMode -eq "auto") "" "#84CC16"

    $followedId = [string](Get-PropValue $State "followedColonyId" "")
    $colonies = Get-PropArray $State "colonies"
    foreach ($c in $colonies) {
        $cid = [string](Get-PropValue $c "id" "")
        if (-not $cid) { continue }
        $ctitle = [string](Get-PropValue $c "title" $cid)
        $comp = [int](Get-PropValue $c "completedTasks" 0)
        $tot = [int](Get-PropValue $c "totalTasks" 0)
        $wrk = [int](Get-PropValue $c "workingCount" 0)
        $err = [int](Get-PropValue $c "errorCount" 0)
        $dotHex = if ($err -gt 0) { "#EF4444" } elseif ($wrk -gt 0) { "#84CC16" } elseif ($tot -gt 0 -and $comp -ge $tot) { "#10B981" } else { "#94A3B8" }
        $sub = if ($tot -gt 0) { "$comp/$tot" } else { "空闲" }
        if ($wrk -gt 0) { $sub = "$sub · $($script:EmojiBolt)$wrk" }
        $isSel = ($script:Prefs.followMode -eq "locked" -and $cid -eq $followedId)
        & $addOption $ctitle $sub $isSel $cid $dotHex
    }
}

function Render-HudState {
    param($State)
    $p = $script:Palette
    if ($null -eq $State) { return }

    # Sync effective followMode if backend fell back from locked -> auto
    $srvFollow = [string](Get-PropValue $State "followMode" "")
    if ($srvFollow -eq "auto" -and $script:Prefs.followMode -eq "locked") {
        $script:Prefs.followMode = "auto"
        $script:Prefs.lockedColonyId = ""
        Update-ToolbarToggleVisuals
    }

    $colony = Get-PropValue $State "colony" $null
    $ants = Get-PropArray $State "ants"
    $tasks = Get-PropArray $State "tasks"
    $progress = Get-PropValue $State "progress" $null
    $serverTime = [double](Get-PropValue $State "serverTime" 0)

    # Progress metrics (honor recovered tasks excluded from total & error)
    $total = 0; $completed = 0; $workingTasks = 0; $errorTasks = 0; $recoveredTasks = 0; $pct = 0
    if ($null -ne $progress) {
        $total = [int](Get-PropValue $progress "total" 0)
        $completed = [int](Get-PropValue $progress "completed" 0)
        $workingTasks = [int](Get-PropValue $progress "working" 0)
        $errorTasks = [int](Get-PropValue $progress "error" 0)
        $recoveredTasks = [int](Get-PropValue $progress "recovered" 0)
        $pct = [int](Get-PropValue $progress "pct" 0)
    } else {
        foreach ($t in $tasks) {
            $st = Get-NormalizedTaskStatus ([string](Get-PropValue $t "status" ""))
            if ($st -eq "recovered") { $recoveredTasks++; continue }
            $total++
            if ($st -eq "done") { $completed++ }
            elseif ($st -eq "working") { $workingTasks++ }
            elseif ($st -eq "error") { $errorTasks++ }
        }
        $pct = if ($total -gt 0) { [int][Math]::Round(($completed / [double]$total) * 100.0) } else { 0 }
    }
    $pct = [Math]::Max(0, [Math]::Min(100, $pct))

    # Classify worker ants (exclude superseded error ants when progress.error == 0)
    $workingAnts = @()
    $errorAnts = @()
    $queuedAnts = @()
    $doneAnts = @()
    foreach ($a in $ants) {
        $aname = [string](Get-PropValue $a "name" "")
        if (-not $aname -or $aname -eq "coordinator") { continue }
        $ast = Get-NormalizedAntState ([string](Get-PropValue $a "state" ""))
        switch ($ast) {
            "working" { $workingAnts += $a }
            "error"   {
                if ($errorTasks -gt 0 -or ($total -eq 0 -and $recoveredTasks -eq 0)) {
                    $errorAnts += $a
                }
            }
            "queued"  { $queuedAnts += $a }
            "done"    { $doneAnts += $a }
        }
    }

    $activeCount = [Math]::Max($workingAnts.Count, $workingTasks)
    $errCount = if ($null -ne $progress -and $errorTasks -eq 0 -and ($total -gt 0 -or $recoveredTasks -gt 0)) {
        0
    } else {
        [Math]::Max($errorAnts.Count, $errorTasks)
    }
    $script:LastRenderedActiveCount = $activeCount + $errCount

    $configConfirmedVal = Get-PropValue $State "configConfirmed" $null
    if ($null -eq $configConfirmedVal -and $null -ne $colony) {
        $cc = Get-PropValue $colony "config_confirmed" $null
        if ($null -ne $cc) { $configConfirmedVal = ([int]$cc -ne 0) }
    }
    $isConfigPending = ($null -ne $colony -and $configConfirmedVal -eq $false)

    # Determine overall HUD status (compact right badges for sleek 262px pill)
    $statusKind = "idle"
    $goalStatusLabel = "待机"
    $pillIcon = ""
    $pillStatusLabel = "待机"
    $dotHex = "#94A3B8"

    if ($errCount -gt 0) {
        $statusKind = "error"
        $goalStatusLabel = "有异常"
        $pillIcon = $script:EmojiWarn
        $pillStatusLabel = "$errCount"
        $dotHex = "#EF4444"
    } elseif ($activeCount -gt 0) {
        $statusKind = "working"
        $goalStatusLabel = "运行中"
        $pillIcon = $script:EmojiBolt
        $pillStatusLabel = "$activeCount"
        $dotHex = if ($p.IsDark) { "#BEF264" } else { "#84CC16" }
    } elseif ($isConfigPending) {
        $statusKind = "confirm"
        $goalStatusLabel = "待确认"
        $pillIcon = ""
        $pillStatusLabel = "待确认"
        $dotHex = "#F59E0B"
    } elseif ($total -gt 0 -and $completed -ge $total) {
        $statusKind = "done"
        $goalStatusLabel = "已完成"
        $pillIcon = $script:EmojiDone
        $pillStatusLabel = ""
        $dotHex = "#10B981"
    }

    # Update Collapsed Pill
    $dotBrush = if ($p.ContainsKey("EnergyColor")) {
        switch ($statusKind) {
            "working" { $p.TickFilled }
            "error"   { $p.ErrorColor }
            "confirm" { $p.WarnColor }
            "done"    { $p.CodexColor }
            default   { $p.IdleColor }
        }
    } else {
        ConvertTo-Brush $dotHex
    }
    $script:PillStatusDot.Fill = $dotBrush
    $script:PillDotGlow.Color = $dotBrush.Color
    $script:PillCountText.Text = "$completed/$total"
    $script:PillPctText.Text = "$pct%"
    $script:PillStatusIcon.Text = $pillIcon
    $script:PillStatusText.Text = $pillStatusLabel
    $script:PillStatusIcon.Margin = New-Object System.Windows.Thickness(0, 0, $(if ($pillIcon -and $pillStatusLabel) { 1.5 } else { 0 }), 0)
    $script:PillStatusText.Foreground = if ($statusKind -eq "error") { $p.ErrorColor } elseif ($statusKind -eq "done") { $p.CodexColor } else { $p.TextPrimary }
    $script:PillStatusIcon.Foreground = if ($statusKind -eq "working") { ConvertTo-Brush "#EAB308" } elseif ($statusKind -eq "error") { $p.ErrorColor } elseif ($statusKind -eq "done") { $p.CodexColor } else { $p.WarnColor }

    $pillTrackW = if ($script:PillBarTrack.ActualWidth -gt 10) { $script:PillBarTrack.ActualWidth } else { 78.0 }
    $script:PillBarFill.Width = [Math]::Round($pillTrackW * ($pct / 100.0), 1)
    Update-ProgressTicks -Ticks $script:PillTicks -Pct $pct

    # Update Goal Box
    $script:GoalTasksText.Text = "$completed / $total tasks"
    $script:GoalPctText.Text = "$pct%"
    Set-StatusBadgeStyle -Kind $statusKind -Label $goalStatusLabel

    $goalTrackW = if ($script:GoalBarTrack.ActualWidth -gt 20) { $script:GoalBarTrack.ActualWidth } else { 330.0 }
    $script:GoalBarFill.Width = [Math]::Round($goalTrackW * ($pct / 100.0), 1)
    Update-ProgressTicks -Ticks $script:GoalTicks -Pct $pct

    $followedTitle = [string](Get-PropValue $State "followedTitle" "")
    if (-not $followedTitle -and $null -ne $colony) {
        $followedTitle = [string](Get-PropValue $colony "title" "")
    }
    if (-not $followedTitle) { $followedTitle = "暂无活动蚁群" }
    $prefix = if ($script:Prefs.followMode -eq "locked") { "锁定: " } else { "跟随: " }
    $script:FollowTitleText.Text = "$prefix$followedTitle"

    if ($script:ColonyPickerOpen) {
        Render-ColonyPicker -State $State
    }

    # Update Working Ants List
    $script:AntsListPanel.Children.Clear()
    $displayAnts = @()
    $displayAnts += $workingAnts
    $displayAnts += $errorAnts
    $displayAnts += $queuedAnts

    if ($displayAnts.Count -gt 0) {
        $script:AntsSectionHeader.Text = "正在工作的工蚁 · $activeCount 活跃"
        foreach ($a in $displayAnts) {
            [void]$script:AntsListPanel.Children.Add((New-AntRowElement -Ant $a -Tasks $tasks -ServerTimeMs $serverTime))
        }
    } elseif ($doneAnts.Count -gt 0) {
        $script:AntsSectionHeader.Text = "最近完成的工蚁 · $($doneAnts.Count) 已完工"
        $recentDone = $doneAnts | Sort-Object { [double](Get-PropValue $_ "updated_at" 0) } -Descending | Select-Object -First 3
        foreach ($a in $recentDone) {
            [void]$script:AntsListPanel.Children.Add((New-AntRowElement -Ant $a -Tasks $tasks -ServerTimeMs $serverTime))
        }
    } else {
        $script:AntsSectionHeader.Text = "正在工作的工蚁 · 0 活跃"
        $emptyTb = New-Object System.Windows.Controls.TextBlock
        $emptyTb.Text = "当前暂无活跃工蚁，静候新任务派发…"
        $emptyTb.FontSize = 11.5
        $emptyTb.Foreground = $p.TextMuted
        $emptyTb.Margin = New-Object System.Windows.Thickness(4, 6, 4, 6)
        [void]$script:AntsListPanel.Children.Add($emptyTb)
    }

    # Update 3-Engine Footer
    $quotas = Get-PropValue $State "quotas" $null
    $agPct = $null
    $codexPct = $null
    $dshTok = 0.0

    if ($null -ne $quotas) {
        $ag = Get-PropValue $quotas "antigravity" $null
        if ($null -ne $ag) {
            $gem = Get-PropValue $ag "gemini" $null
            $cla = Get-PropValue $ag "claude" $null
            $gPct = if ($null -ne $gem) { Get-PropValue $gem "effectiveRemainingPct" (Get-PropValue $gem "remainingPct" $null) } else { $null }
            $cPct = if ($null -ne $cla) { Get-PropValue $cla "effectiveRemainingPct" (Get-PropValue $cla "remainingPct" $null) } else { $null }
            if ($null -ne $gPct) { $agPct = [Math]::Round([double]$gPct) }
            elseif ($null -ne $cPct) { $agPct = [Math]::Round([double]$cPct) }
        }
        $cx = Get-PropValue $quotas "codex" $null
        if ($null -ne $cx) {
            $cxPct = Get-PropValue $cx "effectiveRemainingPct" (Get-PropValue $cx "primaryRemainingPct" $null)
            if ($null -ne $cxPct) { $codexPct = [Math]::Round([double]$cxPct) }
        }
        $dq = Get-PropValue $quotas "dsh" $null
        if ($null -ne $dq) {
            $dshTok = [double](Get-PropValue $dq "colonyTokens" 0)
        }
    }

    $ets = Get-PropValue $State "engineTokenStats" $null
    if ($null -ne $ets) {
        $dshStat = Get-PropValue $ets "dsh" $null
        if ($null -ne $dshStat) {
            $dt = Get-PropValue $dshStat "tokens" (Get-PropValue $dshStat "colonyTokens" 0)
            if ([double]$dt -gt $dshTok) { $dshTok = [double]$dt }
        }
    }
    $totalTok = Get-ColonyTotalTokens $State

    $codexBackpressure = [bool](Get-PropValue $State "codexBackpressure" $false)
    $script:FooterAgText.Text = if ($null -ne $agPct) { "AG $agPct%" } else { "AG --" }
    $script:FooterCodexText.Text = if ($null -ne $codexPct) { "Codex $codexPct%" } else { "Codex --" }
    if ($codexBackpressure) {
        $script:FooterCodexText.Foreground = $p.WarnColor
        $script:FooterCodexDot.Fill = $p.WarnColor
        $script:FooterCodexText.ToolTip = "Codex 触发短暂背压降并发保护"
        $script:FooterCodexDot.ToolTip = "Codex 触发短暂背压降并发保护"
    } else {
        $script:FooterCodexText.Foreground = $p.TextPrimary
        $script:FooterCodexDot.Fill = $p.CodexColor
        $script:FooterCodexText.ToolTip = $null
        $script:FooterCodexDot.ToolTip = $null
    }
    $script:FooterDshText.Text = "DSH $(Format-CompactTokens $dshTok)"
    $script:FooterTotalTokText.Text = "$(Format-CompactTokens $totalTok) tok"

    # Subtle English incidents tooltip only when real incidents exist (zero clutter when empty)
    $incidents = Get-PropArray $State "incidents"
    if ($incidents.Count -gt 0) {
        $openInc = 0
        $resInc = 0
        $tipLines = New-Object System.Collections.ArrayList
        foreach ($inc in $incidents) {
            $isRes = [bool](Get-PropValue $inc "resolved" 0)
            if ($isRes) { $resInc++ } else { $openInc++ }
        }
        $summaryParts = @()
        if ($openInc -gt 0) { $summaryParts += "$openInc open" }
        if ($resInc -gt 0) { $summaryParts += "$resInc resolved" }
        [void]$tipLines.Add("Incident Log ($($summaryParts -join ' · '))")
        $recentInc = @($incidents | Select-Object -First 3)
        foreach ($inc in $recentInc) {
            $tag = if ([bool](Get-PropValue $inc "resolved" 0)) { "[RESOLVED]" } else { "[OPEN]" }
            $msg = [string](Get-PropValue $inc "message" "")
            if ($msg) { [void]$tipLines.Add("$tag $msg") }
        }
        $tipText = ($tipLines -join "`r`n")
        $script:FooterTotalTokText.ToolTip = $tipText
        $script:GoalStatusPill.ToolTip = $tipText
    } else {
        $script:FooterTotalTokText.ToolTip = $null
        $script:GoalStatusPill.ToolTip = $null
    }
    $script:ConnectionHintText.Text = ""
}

function Render-OfflineState {
    $p = $script:Palette
    $script:PillStatusDot.Fill = $p.WarnColor
    $script:PillDotGlow.Color = $p.WarnColor.Color
    $script:PillStatusIcon.Text = $script:EmojiWarn
    $script:PillStatusText.Text = "离线"
    $script:PillStatusText.Foreground = $p.WarnColor
    $script:ConnectionHintText.Text = "重连中..."
}

# ==============================================================================
# 14. Interactive Event Handlers (Native DragMove, Hover, Toolbar, Picker)
# ==============================================================================
$script:StartDragHandler = {
    param($sender, $e)
    if ($e.Handled) { return }
    # Never hijack clicks on interactive buttons, scrollbars, follow row, or colony picker
    $src = $e.OriginalSource
    while ($null -ne $src) {
        if (
            $src -is [System.Windows.Controls.Primitives.ButtonBase] -or
            $src -is [System.Windows.Controls.Primitives.ScrollBar] -or
            $src -eq $script:FollowRowBorder -or
            $src -eq $script:ColonyPickerBorder
        ) {
            return
        }
        if ($src -is [System.Windows.Media.Visual] -or $src -is [System.Windows.Media.Media3D.Visual3D]) {
            $src = [System.Windows.Media.VisualTreeHelper]::GetParent($src)
        } elseif ($src -is [System.Windows.FrameworkContentElement]) {
            $src = $src.Parent
        } else {
            break
        }
    }

    # Double-click on pill or card toggles Pin lock (same ergonomic feel as agy-dart)
    if ($e.ClickCount -eq 2) {
        $e.Handled = $true
        $script:HoverEnterAtUtc = $null
        $script:HoverLeaveAtUtc = $null
        $script:Prefs.pinned = (-not $script:Prefs.pinned)
        Save-HudPrefs -Prefs $script:Prefs
        Update-ToolbarToggleVisuals
        if ($script:Prefs.pinned) {
            Expand-HudCard -Animate $false
        }
        return
    }

    $startL = $script:Window.Left
    $startT = $script:Window.Top
    $script:HoverEnterAtUtc = $null
    $script:HoverLeaveAtUtc = $null
    $script:IsDragging = $true
    $e.Handled = $true
    try {
        $script:Window.DragMove()
    } catch { } finally {
        $script:IsDragging = $false
    }

    $dx = $script:Window.Left - $startL
    $dy = $script:Window.Top - $startT
    $moved = ([Math]::Abs($dx) -gt 3 -or [Math]::Abs($dy) -gt 3)
    if ($moved) {
        $topOffset = if ($script:DanmakuBelow) { 18.0 } else { 140.0 }
        $script:AnchorLeft = $script:Window.Left + 20.0
        $script:AnchorTop = $script:Window.Top + $topOffset
        Update-WindowPosition -SnapEdges $true
        $script:Prefs.left = $script:AnchorLeft
        $script:Prefs.top = $script:AnchorTop
        Save-HudPrefs -Prefs $script:Prefs
    } elseif ($sender -eq $script:PillBorder -and -not $script:IsExpanded) {
        # Crisp click on pill expands immediately
        Expand-HudCard -Animate $true
    }
}

$script:PillBorder.Add_MouseLeftButtonDown($script:StartDragHandler)
$script:ExpandedCardBorder.Add_MouseLeftButtonDown($script:StartDragHandler)

# Hover debounce hooks
$script:PillBorder.Add_MouseEnter({
    if (-not $script:IsExpanded -and -not $script:IsDragging) {
        $script:HoverEnterAtUtc = [DateTime]::UtcNow
        if ($script:MainTimer.Interval.TotalMilliseconds -gt 80) {
            $script:MainTimer.Interval = [TimeSpan]::FromMilliseconds(80)
        }
    }
})
$script:PillBorder.Add_MouseLeave({
    $script:HoverEnterAtUtc = $null
})
$script:ExpandedCardBorder.Add_MouseEnter({
    $script:HoverLeaveAtUtc = $null
})
$script:ExpandedCardBorder.Add_MouseLeave({
    if ($script:IsExpanded -and -not $script:Prefs.pinned -and -not $script:ColonyPickerOpen -and -not $script:IsDragging) {
        $script:HoverLeaveAtUtc = [DateTime]::UtcNow
        if ($script:MainTimer.Interval.TotalMilliseconds -gt 80) {
            $script:MainTimer.Interval = [TimeSpan]::FromMilliseconds(80)
        }
    }
})

# Toolbar buttons
$script:BtnFollow.Add_Click({
    if ($script:Prefs.followMode -eq "auto") {
        $curId = if ($null -ne $script:LatestState) { [string](Get-PropValue $script:LatestState "followedColonyId" "") } else { "" }
        if ($curId) {
            $script:Prefs.followMode = "locked"
            $script:Prefs.lockedColonyId = $curId
        } else {
            # Open picker so user can choose a colony
            $script:ColonyPickerOpen = $true
            $script:ColonyPickerBorder.Visibility = "Visible"
            $script:FollowChevronText.Text = "▴"
            if ($null -ne $script:LatestState) { Render-ColonyPicker -State $script:LatestState }
        }
    } else {
        $script:Prefs.followMode = "auto"
        $script:Prefs.lockedColonyId = ""
    }
    Save-HudPrefs -Prefs $script:Prefs
    Update-ToolbarToggleVisuals
    $script:LastStateSignature = ""
    $script:NextPollAtUtc = [DateTime]::UtcNow
})

$script:BtnDanmaku.Add_Click({
    switch ($script:Prefs.danmakuMode) {
        "all"    { $script:Prefs.danmakuMode = "alerts" }
        "alerts" { $script:Prefs.danmakuMode = "off"; Clear-AllDanmakus }
        default  { $script:Prefs.danmakuMode = "all" }
    }
    Save-HudPrefs -Prefs $script:Prefs
    Update-ToolbarToggleVisuals
})

$script:BtnPin.Add_Click({
    $script:Prefs.pinned = (-not $script:Prefs.pinned)
    Save-HudPrefs -Prefs $script:Prefs
    Update-ToolbarToggleVisuals
    if ($script:Prefs.pinned) {
        Expand-HudCard -Animate $false
    }
})

$script:BtnSkin.Add_Click({
    $skinIndex = [Array]::IndexOf($script:HudSkins, ([string]$script:Prefs.skin).ToLowerInvariant())
    $script:Prefs.skin = $script:HudSkins[($skinIndex + 1) % $script:HudSkins.Length]
    Save-HudPrefs -Prefs $script:Prefs
    Apply-HudTheme
})

$script:BtnTheme.Add_Click({
    $isDarkNow = Get-EffectiveIsDark
    $script:Prefs.theme = if ($isDarkNow) { "light" } else { "dark" }
    Save-HudPrefs -Prefs $script:Prefs
    Apply-HudTheme
})

$script:BtnOpenBoard.Add_Click({
    try {
        [void](Start-Process $script:CurrentApiBase)
    } catch { }
})

$script:BtnRefresh.Add_Click({
    $script:LastStateSignature = ""
    $script:NextPollAtUtc = [DateTime]::UtcNow
})

$script:BtnClose.Add_Click({
    $script:Window.Close()
})

$script:FollowRowBorder.Add_MouseLeftButtonUp({
    param($sender, $e)
    $e.Handled = $true
    $script:ColonyPickerOpen = (-not $script:ColonyPickerOpen)
    $script:ColonyPickerBorder.Visibility = if ($script:ColonyPickerOpen) { "Visible" } else { "Collapsed" }
    $script:FollowChevronText.Text = if ($script:ColonyPickerOpen) { "▴" } else { "▾" }
    if ($script:ColonyPickerOpen -and $null -ne $script:LatestState) {
        Render-ColonyPicker -State $script:LatestState
    }
    $script:ExpandedCardBorder.UpdateLayout()
    Update-WindowPosition -SnapEdges $false
})

# ==============================================================================
# 15. Async Poll Loop, IPC Drain & UI Tick Timer (Zero UI Thread Blocking!)
# ==============================================================================
function Start-AsyncStatePoll {
    if ($null -ne $script:PendingPollTask) { return }
    $payload = [ordered]@{
        followMode = $script:Prefs.followMode
        colonyId   = if ($script:Prefs.followMode -eq "locked") { $script:Prefs.lockedColonyId } else { "" }
    } | ConvertTo-Json -Compress
    $url = "$($script:CurrentApiBase)/api/hud/state"
    $script:PendingPollTask = [AntColonyHud.HttpHelper]::PostJsonAsync($url, $payload, 2500)
}

function Process-IpcMessages {
    while ($true) {
        $raw = $script:PipeServer.TryDequeue()
        if ($null -eq $raw) { break }
        try {
            $msg = $raw | ConvertFrom-Json
            $themeOrSkinChanged = $false
            $newBase = ([string](Get-PropValue $msg "apiBase" "")).Trim().TrimEnd("/")
            if ($newBase) { $script:CurrentApiBase = $newBase }
            $newCid = ([string](Get-PropValue $msg "colonyId" "")).Trim()
            if ($newCid) {
                $script:Prefs.followMode = "locked"
                $script:Prefs.lockedColonyId = $newCid
            }
            $newTheme = ([string](Get-PropValue $msg "theme" "")).Trim().ToLowerInvariant()
            if ($newTheme -in @("light", "dark")) {
                $script:Prefs.theme = $newTheme
                $themeOrSkinChanged = $true
            }
            $newSkin = ([string](Get-PropValue $msg "skin" "")).Trim().ToLowerInvariant()
            if ($newSkin -in $script:HudSkins) {
                $script:Prefs.skin = $newSkin
                $themeOrSkinChanged = $true
            }
            if ($themeOrSkinChanged) {
                Apply-HudTheme
            }
            Save-HudPrefs -Prefs $script:Prefs
            Update-ToolbarToggleVisuals
            if ($script:WindowHandle -ne [IntPtr]::Zero) {
                [AntColonyHud.NativeHelper]::RaiseTopMostNoActivate($script:WindowHandle)
            }
            Update-WindowPosition -SnapEdges $false
            Expand-HudCard -Animate $true
            $script:LastStateSignature = ""
            $script:NextPollAtUtc = [DateTime]::UtcNow
        } catch {
            Write-HudCrashLog "ProcessIpc" $_.Exception
        }
    }
}

$script:MainTimer = New-Object System.Windows.Threading.DispatcherTimer
$script:MainTimer.Interval = [TimeSpan]::FromMilliseconds(80)
$script:MainTimer.Add_Tick({
    $now = [DateTime]::UtcNow

    # 0. ParentPid orphan auto-exit check (~every 3s)
    if ($script:EffectiveParentPid -gt 0 -and $now -ge $script:NextParentCheckUtc) {
        $script:NextParentCheckUtc = $now.AddSeconds(3)
        if (-not [AntColonyHud.NativeHelper]::IsProcessAlive($script:EffectiveParentPid)) {
            $script:Window.Close()
            return
        }
    }

    # 1. Drain Named Pipe IPC commands from re-launch attempts & flush debounced prefs
    Process-IpcMessages
    if ($null -ne $script:PendingPrefsToSave -and $now -ge $script:FlushPrefsAtUtc) {
        $toSave = $script:PendingPrefsToSave
        $script:PendingPrefsToSave = $null
        Save-HudPrefs -Prefs $toSave -Immediate
    }

    # 1b. Complete staged cross-fade transitions & flush any render deferred during animation
    if ($null -ne $script:PendingPillHideAtUtc -and $now -ge $script:PendingPillHideAtUtc) {
        $script:PendingPillHideAtUtc = $null
        if ($script:IsExpanded) {
            $script:PillBorder.Visibility = "Collapsed"
        }
    }
    if ($null -ne $script:PendingCollapseHideAtUtc -and $now -ge $script:PendingCollapseHideAtUtc) {
        $script:PendingCollapseHideAtUtc = $null
        if (-not $script:IsExpanded) {
            $script:ExpandedCardBorder.Visibility = "Collapsed"
            if ($script:BottomLiftedForExpand) {
                $script:BottomLiftedForExpand = $false
                Update-WindowPosition -SnapEdges $false
            }
        }
    }
    if ($null -ne $script:PendingRenderState -and $now -ge $script:TransitionUntilUtc) {
        $deferred = $script:PendingRenderState
        $script:PendingRenderState = $null
        Render-HudState -State $deferred
    }

    # 2. Hover-to-expand (140ms debounce) & Hover-leave collapse (280ms grace)
    if ($null -ne $script:HoverEnterAtUtc -and -not $script:IsExpanded -and -not $script:IsDragging) {
        if ($script:PillBorder.IsMouseOver) {
            if (($now - $script:HoverEnterAtUtc).TotalMilliseconds -ge 140) {
                Expand-HudCard -Animate $true
            }
        } else {
            $script:HoverEnterAtUtc = $null
        }
    }
    if ($script:IsExpanded -and -not $script:Prefs.pinned -and -not $script:ColonyPickerOpen -and -not $script:IsDragging) {
        if ($script:ExpandedCardBorder.IsMouseOver) {
            $script:HoverLeaveAtUtc = $null
        } else {
            if ($null -eq $script:HoverLeaveAtUtc) {
                $script:HoverLeaveAtUtc = $now
            } elseif (($now - $script:HoverLeaveAtUtc).TotalMilliseconds -ge 280) {
                Collapse-HudCard
            }
        }
    }

    # 3. Subtle status dot pulse on collapsed pill ONLY when active (zero-idle-CPU when idle)
    if (-not $script:IsExpanded) {
        if ($script:LastRenderedActiveCount -gt 0) {
            $script:PulseTick++
            $phase = [Math]::Sin($script:PulseTick * 0.22)
            $script:PillStatusDot.Opacity = 0.72 + (0.28 * $phase)
        } elseif ($script:PillStatusDot.Opacity -ne 1.0) {
            $script:PillStatusDot.Opacity = 1.0
        }
    }

    # 4. Update danmaku auto-expiry & fade-out
    if ($script:ActiveDanmakus.Count -gt 0) {
        Update-DanmakuLifecycle
    }

    # 5. Live 1-second timer tick for working ant rows while expanded
    $curSec = [int]$now.Second
    if ($script:IsExpanded -and $script:LastRenderedActiveCount -gt 0 -and $curSec -ne $script:LastTimerRenderSec -and $null -ne $script:LatestState) {
        $script:LastTimerRenderSec = $curSec
        foreach ($child in $script:AntsListPanel.Children) {
            if ($child -is [System.Windows.Controls.Border] -and $child.Child -is [System.Windows.Controls.Grid]) {
                $g = $child.Child
                if ($g.Children.Count -ge 5) {
                    $tb = $g.Children[4]
                    if ($tb -is [System.Windows.Controls.TextBlock] -and $null -ne $tb.Tag -and $tb.Tag.State -eq "working") {
                        $tb.Text = Get-AntElapsedText -Ant $tb.Tag.Ant -NormState "working" -ServerTimeMs ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
                    }
                }
            }
        }
    }

    # 6. Check completed async HTTP poll task (non-blocking + raw payload dedupe)
    if ($null -ne $script:PendingPollTask -and $script:PendingPollTask.IsCompleted) {
        $task = $script:PendingPollTask
        $script:PendingPollTask = $null
        $pollDelayMs = 1200

        try {
            $res = $task.Result
            if ($null -ne $res -and $res.Ok -and $res.Body) {
                $stateSig = $res.Body -replace '"serverTime"\s*:\s*\d+', ''
                if ($stateSig -eq $script:LastStateSignature -and $script:IsConnected) {
                    # Identical colony snapshot -> skip JSON decode & WPF visual tree rebuild
                    $script:ConsecutiveErrors = 0
                } else {
                    $parsed = $res.Body | ConvertFrom-Json
                    if ($parsed -and (Get-PropValue $parsed "ok" $false)) {
                        $script:IsConnected = $true
                        $script:ConsecutiveErrors = 0
                        $script:LastStateSignature = $stateSig
                        $script:LatestState = $parsed

                        # Diff and emit live danmaku ribbons
                        $newEvents = @(Invoke-HudDanmakuDiff -Tracker $script:DiffTracker -State $parsed -DanmakuMode $script:Prefs.danmakuMode -NowUtc $now)
                        foreach ($ev in $newEvents) {
                            Add-DanmakuRibbon -Ev $ev
                        }

                        # Defer heavy WPF visual tree rebuild if expand/collapse morph is mid-flight (keeps 60fps locked)
                        if ($now -lt $script:TransitionUntilUtc) {
                            $script:PendingRenderState = $parsed
                        } else {
                            $script:PendingRenderState = $null
                            Render-HudState -State $parsed
                        }
                    } else {
                        $script:ConsecutiveErrors++
                        $pollDelayMs = 2000
                    }
                }
            } else {
                $script:ConsecutiveErrors++
                $pollDelayMs = if ($script:ConsecutiveErrors -ge 3) { 2500 } else { 1500 }
                if ($script:ConsecutiveErrors -ge 2) {
                    $script:IsConnected = $false
                    $script:LastStateSignature = ""
                    Render-OfflineState
                }
            }
        } catch {
            $script:ConsecutiveErrors++
            $pollDelayMs = 2500
            if ($script:ConsecutiveErrors -ge 2) {
                $script:IsConnected = $false
                $script:LastStateSignature = ""
                Render-OfflineState
            }
        }

        $script:NextPollAtUtc = [DateTime]::UtcNow.AddMilliseconds($pollDelayMs)
    }

    # 7. Launch next async poll when due
    if ($null -eq $script:PendingPollTask -and $now -ge $script:NextPollAtUtc) {
        Start-AsyncStatePoll
    }

    # 8. Adaptive timer cadence (40ms during morph, 80ms hover/drag/danmaku/pill-pulse, 250ms steady-state expanded/idle -> ~0% idle CPU)
    $inTransition = ($now -lt $script:TransitionUntilUtc) -or ($null -ne $script:PendingPillHideAtUtc) -or ($null -ne $script:PendingCollapseHideAtUtc)
    $needsFastTick = $script:IsDragging -or ($null -ne $script:HoverEnterAtUtc) -or ($null -ne $script:HoverLeaveAtUtc) -or ($script:ActiveDanmakus.Count -gt 0) -or ((-not $script:IsExpanded) -and ($script:LastRenderedActiveCount -gt 0))
    $targetMs = if ($inTransition) { 40 } elseif ($needsFastTick) { 80 } else { 250 }
    if ([int]$script:MainTimer.Interval.TotalMilliseconds -ne $targetMs) {
        $script:MainTimer.Interval = [TimeSpan]::FromMilliseconds($targetMs)
    }
})

# ==============================================================================
# 16. Window Lifecycle, Zero-Focus-Steal Hook, Crash Logging & Clean Shutdown
# ==============================================================================
$script:Window.Dispatcher.Add_UnhandledException({
    param($sender, $e)
    Write-HudCrashLog -Context "DispatcherUnhandled" -ExceptionOrMessage $e.Exception
    $e.Handled = $true
})

[AppDomain]::CurrentDomain.Add_UnhandledException({
    param($sender, $e)
    Write-HudCrashLog -Context "AppDomainUnhandled" -ExceptionOrMessage $e.ExceptionObject
})

$script:Window.Add_SourceInitialized({
    $helper = New-Object System.Windows.Interop.WindowInteropHelper($script:Window)
    $script:WindowHandle = $helper.Handle
    [AntColonyHud.NativeHelper]::ApplyNoActivateOverlayStyle($script:WindowHandle)
    $script:HwndSource = [System.Windows.Interop.HwndSource]::FromHwnd($script:WindowHandle)
    if ($null -ne $script:HwndSource) {
        $script:NoActivateHookDelegate = [Delegate]::CreateDelegate(
            [System.Windows.Interop.HwndSourceHook],
            [AntColonyHud.NativeHelper],
            "NoActivateWndProc"
        )
        $script:HwndSource.AddHook($script:NoActivateHookDelegate)
    }
    Update-WindowPosition -SnapEdges $false
})

$script:Window.Add_Loaded({
    Apply-HudTheme
    if ($script:Prefs.pinned) {
        Expand-HudCard -Animate $false
    } else {
        $script:IsExpanded = $false
        $script:ExpandedCardBorder.Visibility = "Collapsed"
        $script:PillBorder.Visibility = "Visible"
    }
    Update-WindowPosition -SnapEdges $false
    $script:MainTimer.Start()
    Start-AsyncStatePoll
})

$script:Window.Add_Closed({
    try { $script:MainTimer.Stop() } catch { }
    try {
        if ($null -ne $script:HwndSource -and $null -ne $script:NoActivateHookDelegate) {
            $script:HwndSource.RemoveHook($script:NoActivateHookDelegate)
        }
    } catch { }
    try {
        $script:Prefs.left = $script:AnchorLeft
        $script:Prefs.top = $script:AnchorTop
        Save-HudPrefs -Prefs $script:Prefs -Immediate
    } catch { }
    try { $script:PipeServer.Dispose() } catch { }
    try {
        if ($script:MutexCreated) { $script:SingleInstanceMutex.ReleaseMutex() }
        $script:SingleInstanceMutex.Dispose()
    } catch { }
})

try {
    [void]$script:Window.ShowDialog()
} catch {
    Write-HudCrashLog -Context "ShowDialog" -ExceptionOrMessage $_.Exception
    throw
}
