# Only the scheduled interactive process starts the worker. The SSH receiver
# authenticates that login and carries bytes; it never interprets GUI actions.
param([ValidatePattern('^[0-9a-f]{32}$')][string]$Launch,
      [switch]$Once,[ValidatePattern('^[0-9a-f]{64}$')][string]$Endpoint)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$shell=[Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
if ([IO.Path]::GetFileName($shell) -notin @('pwsh.exe','powershell.exe')) { exit 5 }
if ($Once) { Add-Type -Path "$PSScriptRoot\ssh-pipe.cs" }
if ($Launch) {
  . "$PSScriptRoot\session.ps1"
  $login=Get-CoffeeSession
  if ($login.Reason -or !$login.Login -or !$login.Instance) { exit 4 }
  $instance=Get-CoffeeDigest ($login.Login+'/'+$login.Instance)
  $start=New-Object Diagnostics.ProcessStartInfo
  $start.FileName=Join-Path $PSScriptRoot 'node.exe'
  $start.WorkingDirectory=$PSScriptRoot
  $start.UseShellExecute=$false
  $start.CreateNoWindow=$true
  $start.Arguments='"worker.mjs" "\\.\pipe\coffee-r14-'+$Launch+'" "'+$instance+'"'
  foreach ($key in @('NODE_OPTIONS','NODE_PATH','NODE_COMPILE_CACHE')) {
    $start.EnvironmentVariables.Remove($key)
  }
  # The interactive user may have a different PATH from the SSH login.
  $start.EnvironmentVariables['CU_WINDOWS_SHELL']=$shell
  if ($Once) {
    if (!$Endpoint) { exit 5 }
    $start.Arguments+=' --once'
    $start.RedirectStandardInput=$true
    $listener=[CoffeePipe]::Listen('cu-once-'+$Endpoint)
  }
  try {
    $worker=[Diagnostics.Process]::Start($start)
    if ($Once) { [CoffeePipe]::Forward($listener,$worker) }
    $worker.WaitForExit()
    exit $worker.ExitCode
  } finally {
    if ($listener) { $listener.Dispose() }
    if ($worker) { $worker.Dispose() }
  }
}

if ($Once) {
  try {
    $request=[CoffeePipe]::ReadCommand()
    $msg=ConvertFrom-Json -InputObject $request
    if ($msg.session -isnot [string] -or $msg.session -cnotmatch '^[a-f0-9]{64}$' -or
        $msg.name -isnot [string] -or ($msg.id -isnot [int] -and $msg.id -isnot [long]) -or
        $msg.id -lt 1 -or ($msg.name -ceq 'open' -and $msg.id -ne 1)) { throw 'invalid_command' }
  } catch {
    # Parser diagnostics may echo pieces of the request.
    [Console]::Error.WriteLine('invalid_command')
    exit 5
  }
  $Endpoint=[CoffeePipe]::Digest($msg.session)
  if ($msg.name -cne 'open') {
    # Only the original worker knows how to derive this command's private
    # pipe name. Do not register another task even if the session has ended.
    $route=[guid]::NewGuid().ToString('N')
    $name=[CoffeePipe]::Digest($msg.session+$route).Substring(0,32)
    $pipe=[CoffeePipe]::Listen('coffee-r14-'+$name)
    try {
      $sessionId=[CoffeePipe]::Notify('cu-once-'+$Endpoint,$route)
      [CoffeePipe]::Validate($pipe,$sessionId,5000)
      [CoffeePipe]::Exchange($pipe,$request)
    } finally { $pipe.Dispose() }
    return
  }
}

. "$PSScriptRoot\session.ps1"
$user=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$first=Resolve-CoffeeSession
if ($first.Reason -or !$first.Login -or !$first.Instance) {
  $reason=if ($first.Reason -match '^desktop_[a-z_]+$') { $first.Reason } else { 'desktop_session_unknown' }
  # No pipe or scheduled task exists yet. A later failure after Start-ScheduledTask
  # cannot make this assertion, even when the session error is identical.
  [Console]::WriteLine('{"id":1,"error":"'+$reason+'","workerStarted":false}')
  exit 4
}
if (!$Once) { Add-Type -Path "$PSScriptRoot\ssh-pipe.cs" }
$nonce=[guid]::NewGuid().ToString('N')
$name='Computer Use '+$nonce
$pipe=[CoffeePipe]::Listen('coffee-r14-'+$nonce)
$registered=$false
try {
  $arguments='-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "'+$PSCommandPath+'" -Launch '+$nonce
  if ($Once) { $arguments+=' -Once -Endpoint '+$Endpoint }
  $action=New-ScheduledTaskAction -Execute $shell -Argument $arguments -WorkingDirectory $PSScriptRoot
  $principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  # Demand start only. Expire the registration even if the receiver is killed.
  $trigger=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1)
  $trigger.Enabled=$false
  $trigger.EndBoundary=(Get-Date).AddHours(2).ToString('s')
  $settings=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 2) -DeleteExpiredTaskAfter (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
  $registered=$true
  Start-ScheduledTask -TaskName $name
  [CoffeePipe]::Validate($pipe,$first.Id,22000)
  $again=Get-CoffeeSession
  if ($again.Reason -or $again.Instance -cne $first.Instance -or $again.Login -cne $first.Login) {
    [Console]::WriteLine('{"id":1,"error":"desktop_session_changed"}')
    exit 4
  }
  # Removing an on-demand task does not stop a running instance. Dispose of
  # the registration before handing the worker any part of the Host request.
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
  $registered=$false
  if ($Once) { [CoffeePipe]::Exchange($pipe,$request) } else { [CoffeePipe]::Relay($pipe) }
} finally {
  $pipe.Dispose()
  if ($registered) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
}
