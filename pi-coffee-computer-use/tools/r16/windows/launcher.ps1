# Read installation and process metadata only. Never execute a registry command,
# the contents of a shortcut, or a name supplied by a tool.
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
$q=[Console]::ReadLine() | ConvertFrom-Json
$candidates=@{}
function Add-Program([string]$candidate){
 if(!$candidate){return}
 $candidate=[Environment]::ExpandEnvironmentVariables($candidate.Trim().Trim('"'))
 if($candidate -notmatch '^[a-z]:\\[^:"<>|?*]+\.exe$'){return}
 $item=Get-Item -LiteralPath $candidate -ErrorAction SilentlyContinue
 if($item -and !$item.PSIsContainer -and !($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){
   $candidates[$item.FullName]=$true
 }
}
function Find-Package([string]$appId){
 if($appId -notmatch '^([A-Za-z0-9._-]+)!([A-Za-z0-9._-]+)$'){return}
 $family=$Matches[1]
 $id=$Matches[2]
 foreach($pkg in (Get-AppxPackage -ErrorAction SilentlyContinue | Where-Object { $_.PackageFamilyName -eq $family })){
  $manifest=Get-AppxPackageManifest -Package $pkg.PackageFullName -ErrorAction SilentlyContinue
  foreach($app in $manifest.Package.Applications.Application){
   if($app.Id -eq $id -and $app.Executable -and ![IO.Path]::IsPathRooted($app.Executable)){
    $full=[IO.Path]::GetFullPath([IO.Path]::Combine($pkg.InstallLocation,$app.Executable))
    if($full.StartsWith($pkg.InstallLocation+'\',[StringComparison]::OrdinalIgnoreCase)){ Add-Program $full }
   }
  }
 }
}
if($q.exe){
 Add-Program $q.exe
}elseif($q.extension){
 $ext=[string]$q.extension
 if($ext -notmatch '^\.[A-Za-z0-9_+-]{1,32}$'){throw 'invalid_extension'}
 $choice=Get-ItemProperty -LiteralPath ('HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\'+$ext+'\UserChoice') -ErrorAction SilentlyContinue
 if($choice.ProgId -match '^[a-z0-9._-]+$'){
  $appKey=Get-ItemProperty -LiteralPath ('Registry::HKEY_CLASSES_ROOT\'+$choice.ProgId+'\Application') -ErrorAction SilentlyContinue
  Find-Package $appKey.AppUserModelID
 }
 if(!$candidates.Count){
  # ASSOCSTR_EXECUTABLE returns a path, not a command line.
  Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using System.Text;
public static class CoffeeAssociation {
 [DllImport("shlwapi.dll", CharSet=CharSet.Unicode)]
 private static extern int AssocQueryStringW(uint flags, uint kind, string name, string verb, StringBuilder output, ref uint length);
 public static string Find(string ext) {
   uint size=32768; var path=new StringBuilder((int)size);
   return AssocQueryStringW(0,2,ext,"open",path,ref size)==0 ? path.ToString() : null;
 }
}
'@
  Add-Program ([CoffeeAssociation]::Find($ext))
 }
}else{
 $name=([string]$q.name) -replace '\.exe$',''
 if(!$name -or $name.Length -gt 160 -or $name -match '[\\/:*?"<>|\x00-\x1f]'){throw 'invalid_program'}
 foreach($hive in @('HKCU:','HKLM:')){
  foreach($base in @('\Software\Microsoft\Windows\CurrentVersion\App Paths\','\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\')){
   $entry=Get-Item -LiteralPath ($hive+$base+$name+'.exe') -ErrorAction SilentlyContinue
   if($entry){Add-Program ($entry.GetValue(''))}
  }
 }
 if(!$candidates.Count){
  foreach($folder in @('Programs','CommonPrograms')){
   $dir=[Environment]::GetFolderPath($folder)
   if(!$dir){continue}
   foreach($lnk in (Get-ChildItem -LiteralPath $dir -Recurse -File -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.BaseName -eq $name })){
    $shortcut=(New-Object -ComObject WScript.Shell).CreateShortcut($lnk.FullName)
    if(!$shortcut.Arguments){Add-Program $shortcut.TargetPath}
   }
  }
  foreach($app in (Get-StartApps -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq $name })){
   Find-Package $app.AppID
  }
 }
}
if($candidates.Count -ne 1){
 [Console]::WriteLine((@{ambiguous=($candidates.Count -gt 1)} | ConvertTo-Json -Compress))
 exit 0
}
$file=@($candidates.Keys)[0]
$session=[Diagnostics.Process]::GetCurrentProcess().SessionId
$instances=@(foreach($p in [Diagnostics.Process]::GetProcessesByName([IO.Path]::GetFileNameWithoutExtension($file))){
 try{
  if($p.SessionId -eq $session -and $p.MainModule.FileName -eq $file){
   @{pid=$p.Id;birth=$p.StartTime.ToFileTimeUtc().ToString()}
  }
 }catch{if(!$p.HasExited){throw 'process_unknown'}}finally{$p.Dispose()}
})
[Console]::WriteLine((@{exe=$file;instances=$instances}|ConvertTo-Json -Depth 4 -Compress))
