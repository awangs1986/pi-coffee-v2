# Private, read-only window and process identity probe.
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public static class CoffeeGuard {
  [DllImport("wtsapi32.dll",ExactSpelling=true)] static extern bool WTSQuerySessionInformationW(IntPtr server,int session,int kind,out IntPtr data,out int size);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr data);
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags,bool inherit,uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr obj,int index,StringBuilder name,int size,out int needed);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd,out int pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd,uint cmd);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd,out Rect rect);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hwnd,int flags);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process,out long start,out long exit,out long kernel,out long user);
  [DllImport("kernel32.dll")] static extern bool ProcessIdToSessionId(int pid,out int session);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int left,top,right,bottom; }

  static readonly int session=Process.GetCurrentProcess().SessionId;
  static readonly SecurityIdentifier user=WindowsIdentity.GetCurrent().User;
  static long login;

  public static bool Current() {
    IntPtr data; int bytes;
    if(session<=0 || !WTSQuerySessionInformationW(IntPtr.Zero,session,25,out data,out bytes))return false;
    try {
      // WTSINFOEXW level 1, active and unlocked, still the initial logon.
      if(data==IntPtr.Zero || bytes<176 || Marshal.ReadInt32(data)!=1 ||
          Marshal.ReadInt32(data,8)!=session || Marshal.ReadInt32(data,12)!=0 ||
          Marshal.ReadInt32(data,16)!=1)return false;
      long now=Marshal.ReadInt64(data,168);
      if(login==0)login=now;
      if(now<=0 || now!=login)return false;
    } finally { WTSFreeMemory(data); }
    IntPtr desktop=OpenInputDesktop(0,false,1);
    if(desktop==IntPtr.Zero)return false;
    try {
      int needed; var name=new StringBuilder(128);
      return GetUserObjectInformation(desktop,2,name,256,out needed) &&
        String.Equals(name.ToString(),"Default",StringComparison.OrdinalIgnoreCase);
    } finally { CloseDesktop(desktop); }
  }

  public static object Inspect(int pid,long window) {
    IntPtr hwnd=new IntPtr(window);
    if(!IsWindow(hwnd))return null;
    int actual,sid;
    uint thread=GetWindowThreadProcessId(hwnd,out actual);
    if(thread==0 || actual!=pid)throw new InvalidOperationException();
    // Pin the process while sampling its token and creation time.
    IntPtr process=OpenProcess(0x1000,false,pid);
    if(process==IntPtr.Zero)throw new InvalidOperationException();
    try {
      long start,exit,kernel,cpu; IntPtr token;
      if(!ProcessIdToSessionId(pid,out sid) || sid!=session ||
         !GetProcessTimes(process,out start,out exit,out kernel,out cpu) || start<=0 ||
         !OpenProcessToken(process,8,out token))throw new InvalidOperationException();
      try {
        using(var identity=new WindowsIdentity(token)) {
          if(!user.Equals(identity.User))throw new InvalidOperationException();
        }
      } finally { CloseHandle(token); }
      Rect r;
      long owner=GetWindow(hwnd,4).ToInt64(), front=GetForegroundWindow().ToInt64();
      uint dpi=GetDpiForWindow(hwnd);
      long monitor=MonitorFromWindow(hwnd,2).ToInt64();
      if(dpi==0 || monitor==0 || !GetWindowRect(hwnd,out r) ||
         GetWindowThreadProcessId(hwnd,out actual)!=thread || actual!=pid)throw new InvalidOperationException();
      return new { birth=start.ToString(),owner=owner,focused=front==window,foreground=front,
        layout=String.Join("/",r.left,r.top,r.right,r.bottom,monitor,dpi) };
    } finally { CloseHandle(process); }
  }
}
'@

while ($null -ne ($line=[Console]::ReadLine())) {
  if ($line.Length -gt 40) { break }
  if (![CoffeeGuard]::Current()) { [Console]::WriteLine('false'); break }
  if ($line -eq '[]') { [Console]::WriteLine('true'); continue }
  if ($line -match '^\[0,([1-9][0-9]{0,9})(?:,([1-9][0-9]{0,9}))?\]$') {
    $childId=[int]$Matches[1]
    $parentId=[int]$Matches[2]
    $proc=$null
    try {
      try { $proc=[Diagnostics.Process]::GetProcessById($childId) }
      catch [ArgumentException] { [Console]::WriteLine('null'); continue }
      if ($parentId) {
        $null=$proc.Handle
        # Only new launches need an ownership check. A Work sample may also
        # include session 0 command processes registered by the trusted Host.
        $row=Get-CimInstance Win32_Process -Filter "ProcessId=$childId" -Property ParentProcessId
        if ($row.ParentProcessId -ne $parentId -or $proc.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) {
          throw 'unowned'
        }
      }
      $record=[pscustomobject]@{pid=$childId;sessionId=$proc.SessionId;
        createdAt=$proc.StartTime.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture);
        workingSetMB=[math]::Ceiling($proc.WorkingSet64/1MB)}
      if ($proc.HasExited) { [Console]::WriteLine('null') }
      else { [Console]::WriteLine((ConvertTo-Json -Compress -InputObject $record)) }
    } catch { [Console]::WriteLine('{"error":"process_unknown"}') }
    finally { if ($proc) { $proc.Dispose() } }
    continue
  }
  if ($line -match '^\[([1-9][0-9]{0,9})\]$') {
    try {
      $proc=[Diagnostics.Process]::GetProcessById([int]$Matches[1])
      if ($proc.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) { throw 'session' }
      [Console]::WriteLine('"'+$proc.StartTime.ToFileTimeUtc().ToString()+'"')
    } catch { [Console]::WriteLine('null') }
    finally { if ($proc) { $proc.Dispose() } }
    continue
  }
  if (!($line -match '^\[([1-9][0-9]{0,9}),([1-9][0-9]{0,15})\]$')) { break }
  try {
    $result=[CoffeeGuard]::Inspect([int]$Matches[1],[long]$Matches[2])
    if ($null -eq $result) { [Console]::WriteLine('null') }
    else { [Console]::WriteLine((ConvertTo-Json -Compress -InputObject $result)) }
  } catch { [Console]::WriteLine('{"error":"identity_unavailable"}') }
}
