# A desktop handle can remain valid after an RDP disconnect. WTS connection
# and lock state must both be known for this exact interactive session.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CoffeeSession {
  [DllImport("wtsapi32.dll", CharSet=CharSet.Unicode)]
  static extern bool WTSQuerySessionInformationW(IntPtr server,int sessionId,int infoClass,out IntPtr buffer,out int bytes);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr buffer);
  // Prefix of WTSINFOEXW. The level-one union includes LARGE_INTEGER fields
  // and starts on an eight-byte boundary, including in a 32-bit helper.
  [StructLayout(LayoutKind.Explicit,Size=176)]
  public struct State {
    [FieldOffset(0)] public int Level;
    [FieldOffset(8)] public int Session;
    [FieldOffset(12)] public int Connection;
    [FieldOffset(16)] public int Flags;
    // Three WCHAR arrays (33 + 21 + 18), then align the first LARGE_INTEGER.
    [FieldOffset(168)] public long LogonTime;
    public string ConnectionState { get { return Connection==4?"disconnected":Connection==0?"active":"unknown"; } }
    public string LockState { get { return Flags==0?"locked":Flags==1?"unlocked":"unknown"; } }
    public string Reason {
      get {
        if(Connection==4)return "desktop_session_disconnected";
        if(Connection!=0)return "desktop_session_unknown";
        if(Flags==0)return "desktop_session_locked";
        return Flags==1 ? "" : "desktop_session_unknown";
      }
    }
  }
  [DllImport("kernel32.dll")] static extern uint WTSGetActiveConsoleSessionId();
  [DllImport("wtsapi32.dll",CharSet=CharSet.Unicode)]
  static extern bool WTSEnumerateSessionsW(IntPtr server,int reserved,int version,out IntPtr list,out int count);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [StructLayout(LayoutKind.Sequential)]
  struct Row { public int Id; public IntPtr Station; public int Connection; }
  public static string DisplayReason(int count,int width,int height) {
    return count>0 && width>0 && height>0 ? "" : "desktop_display_unavailable";
  }
  // Test the topology inside the GUI process. A dark monitor alone is not
  // evidence that UI Automation, a virtual display or a window has been lost.
  public static string Display() {
    return DisplayReason(GetSystemMetrics(80),GetSystemMetrics(78),GetSystemMetrics(79));
  }
  public static string Classify(int matches,int shells,bool vacant,bool uncertain,string reason) {
    if(uncertain || matches>1 || shells>1)return "desktop_session_unknown";
    if(matches==0)return vacant && shells==0 ? "desktop_login_required" : "desktop_session_unknown";
    if(!String.IsNullOrEmpty(reason))return reason;
    return shells==1 ? "" : "desktop_shell_pending";
  }
  static string Text(int id,int kind) {
    IntPtr p=IntPtr.Zero;int size;
    try {
      if(!WTSQuerySessionInformationW(IntPtr.Zero,id,kind,out p,out size) || p==IntPtr.Zero || size<2)
        throw new InvalidOperationException();
      return Marshal.PtrToStringUni(p);
    } finally { if(p!=IntPtr.Zero)WTSFreeMemory(p); }
  }
  // Never infer "no user" from absence of Explorer. Include disconnected
  // logons even when their shell has exited. Return no names to the caller.
  public static string Select(string sid,int[] shells,out int selected) {
    string result=SelectOwner(sid,shells,out selected);
    if(result!="" && result!="desktop_shell_pending")return result;
    string reason=Reason(selected);
    return reason==""?result:reason;
  }
  public static string SelectOwner(string sid,int[] shells,out int selected) {
    selected=0;
    IntPtr rows=IntPtr.Zero;int count;
    const string unknown="desktop_session_unknown";
    try {
      uint console=WTSGetActiveConsoleSessionId();
      if(!WTSEnumerateSessionsW(IntPtr.Zero,0,1,out rows,out count) || count<1 || count>4096)return unknown;
      int matches=0;
      bool uncertain=false,vacant=false;
      for(int i=0;i<count;i++) {
        Row row=(Row)Marshal.PtrToStructure(IntPtr.Add(rows,i*Marshal.SizeOf(typeof(Row))),typeof(Row));
        if(row.Id<=0 || row.Connection==6)continue; // service session and listeners
        string user=Text(row.Id,5);
        if(String.IsNullOrEmpty(user)){
          if((uint)row.Id==console && row.Connection==1)vacant=true;
          else uncertain=true;
          continue;
        }
        string domain=Text(row.Id,7);
        if(String.IsNullOrEmpty(domain))return unknown;
        var account=new System.Security.Principal.NTAccount(domain,user);
        if(account.Translate(typeof(System.Security.Principal.SecurityIdentifier)).Value!=sid){uncertain=true;continue;}
        matches++;selected=row.Id;
      }
      if(shells.Length==1 && shells[0]!=selected)uncertain=true;
      return Classify(matches,shells.Length,vacant,uncertain,"");
    } catch { return unknown; }
    finally { if(rows!=IntPtr.Zero)WTSFreeMemory(rows); }
  }
  public static string Reason(int session) { return Inspect(session).Reason; }
  public static State Inspect(int session) {
    IntPtr p = IntPtr.Zero;
    int bytes;
    State unknown=new State { Connection=-1, Flags=-1 };
    if(session<=0) return unknown;
    try {
      if(!WTSQuerySessionInformationW(IntPtr.Zero,session,25,out p,out bytes) ||
          p==IntPtr.Zero || bytes<Marshal.SizeOf(typeof(State))) return unknown;
      State s=(State)Marshal.PtrToStructure(p, typeof(State));
      if(s.Level!=1 || s.Session!=session)return unknown;
      return s;
    } catch { return unknown; }
    finally { if(p!=IntPtr.Zero)WTSFreeMemory(p); }
  }
}
'@

function Get-CoffeeWindowsSample {
 $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
 $shells=@(Get-CimInstance Win32_Process -ErrorAction Stop -Filter "Name='explorer.exe'" | Where-Object {
  $_.SessionId -gt 0 -and (Invoke-CimMethod -InputObject $_ -MethodName GetOwnerSid -ErrorAction Stop).Sid -eq $sid
 } | Sort-Object CreationDate,ProcessId)
 [int[]]$sessions=@($shells | Select-Object -ExpandProperty SessionId -Unique)
 [int]$id=0
 $reason=[CoffeeSession]::SelectOwner($sid,$sessions,[ref]$id)
 $state=if(!$reason -or $reason -eq 'desktop_shell_pending'){[CoffeeSession]::Inspect($id)}
 [pscustomobject]@{Sid=$sid;Id=$id;Shell=$shells[0];Reason=$reason;State=$state}
}
function Get-CoffeeDigest([string]$key) {
 $hash=[Security.Cryptography.SHA256]::Create()
 try{[BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($key))).Replace('-','').ToLowerInvariant()}
 finally{$hash.Dispose()}
}
function New-CoffeeSessionResult {
 [pscustomobject]@{Id=0;Instance=$null;Login=$null;Reason='desktop_session_unknown'
   Connection='unknown';Lock='unknown';Ownership='unknown';Display='unknown'}
}
function Get-CoffeeDisplayReason([int]$id) {
 # An SSH receiver cannot measure the topology of another session.
 if([Diagnostics.Process]::GetCurrentProcess().SessionId -eq $id){[CoffeeSession]::Display()}
}
function Get-CoffeeSession {
 $answer=New-CoffeeSessionResult
 try{$sample=Get-CoffeeWindowsSample}catch{return $answer}
 $state=$sample.State
 $answer.Reason=$sample.Reason
 if($sample.Reason -eq 'desktop_login_required'){$answer.Ownership='vacant'}
 if(!$state){return $answer}
 $answer.Id=$sample.Id
 $answer.Ownership='matched'
 $answer.Connection=$state.ConnectionState
 $answer.Lock=$state.LockState
 if($state.Reason){$answer.Reason=$state.Reason}
 if($state.LogonTime -le 0){
  if(!$state.Reason){$answer.Reason='desktop_session_unknown'}
  return $answer
 }
 $key="$($sample.Sid)/$($sample.Id)"
 $answer.Login=Get-CoffeeDigest "$key/$($state.LogonTime)"
 $shell=$sample.Shell
 if($shell){
  $answer.Instance=Get-CoffeeDigest "$key/$($shell.ProcessId)/$($shell.CreationDate.ToFileTimeUtc())"
 }
 if(!$answer.Reason){
  $display=Get-CoffeeDisplayReason $answer.Id
  if($display -eq 'desktop_display_unavailable'){$answer.Display='unavailable';$answer.Reason=$display}
  elseif($null -ne $display){$answer.Display='available'}
 }
 return $answer
}
function Resolve-CoffeeSession {
 $first=Get-CoffeeSession
 if($first.Login -and $first.Lock -eq 'unlocked' -and $first.Reason -in @('desktop_session_disconnected','desktop_shell_pending')){
  # Passive recheck only. Do not switch, reconnect or unlock an OS session.
  Start-Sleep -Milliseconds 750
  $next=Get-CoffeeSession
  if($next.Id -eq $first.Id -and $next.Id -gt 0 -and $first.Login -ceq $next.Login -and
     (!$first.Instance -or $first.Instance -eq $next.Instance) -and
     ($first.Reason -ne 'desktop_session_disconnected' -or $first.Instance)){return $next}
  return New-CoffeeSessionResult
 }
 return $first
}
