// The policy takes a task provider so it can be run without connecting to Task Scheduler.
export const taskPolicy = String.raw`
function Same-MhUser($user, $sid) {
  if ($user -eq $sid) { return $true }
  if (!$user) { return $false }
  try {
    $account = [System.Security.Principal.NTAccount]::new($user)
    return $account.Translate([System.Security.Principal.SecurityIdentifier]).Value -eq $sid
  } catch { return $false }
}
function Test-MhOwnership($task, $request, $sid) {
  $definition = $task.Definition
  if ($definition.RegistrationInfo.Description -cne $request.marker) { return $false }
  $owner = [System.Security.AccessControl.RawSecurityDescriptor]::new($task.GetSecurityDescriptor(1)).Owner.Value
  if ($owner -ne $sid) { return $false }
  $principal = $definition.Principal
  if (!(Same-MhUser $principal.UserId $sid) -or $principal.LogonType -ne 3 -or $principal.RunLevel -ne 0 -or $principal.GroupId) { return $false }
  if ($definition.Actions.Count -ne 1 -or $definition.Actions.Context -cne $principal.Id) { return $false }
  $action = $definition.Actions.Item(1)
  if ($action.Type -ne 0 -or $action.Path -ine $request.executable -or
    $action.Arguments -cne $request.arguments -or $action.WorkingDirectory -ine $request.workingDirectory) { return $false }
  if ($definition.Triggers.Count -ne 2) { return $false }
  $repeat = $definition.Triggers.Item(1)
  $logon = $definition.Triggers.Item(2)
  return $repeat.Type -eq 1 -and $repeat.Enabled -and $repeat.Repetition.Interval -eq 'PT5M' -and
    !$repeat.EndBoundary -and $logon.Type -eq 9 -and $logon.Enabled -and (Same-MhUser $logon.UserId $sid)
}
function Mh-Result($status, $reason = 'ok') {
  return @{status=$status; reason=$reason}
}
function Read-MhState($task) {
  if ($task.Enabled) { return 'enabled' }
  return 'disabled'
}
function Invoke-MhTask($request, $sid, $name) {
  $task = Find-MhTask $name
  if ($task -and !(Test-MhOwnership $task $request $sid)) { return (Mh-Result 'unknown' 'foreign') }

  switch ($request.action) {
    'query' {
      if (!$task) { return (Mh-Result 'missing') }
      return (Mh-Result (Read-MhState $task))
    }
    'install' {
      if ($task) { return (Mh-Result (Read-MhState $task) 'exists') }
      New-MhTask $name $request $sid
      $expected = 'enabled'
    }
    'enable' {
      if (!$task) { return (Mh-Result 'missing' 'absent') }
      if (!$task.Enabled) { $task.Enabled = $true }
      $expected = 'enabled'
    }
    'disable' {
      if (!$task) { return (Mh-Result 'missing' 'absent') }
      if ($task.Enabled) { $task.Enabled = $false }
      $expected = 'disabled'
    }
    'remove' {
      if (!$task) { return (Mh-Result 'missing' 'absent') }
      Remove-MhTask $name
      $expected = 'missing'
    }
    default { return (Mh-Result 'unknown' 'unconfirmed') }
  }

  $after = Find-MhTask $name
  if (!$after -and $expected -eq 'missing') { return (Mh-Result 'missing') }
  if ($after -and (Test-MhOwnership $after $request $sid) -and (Read-MhState $after) -eq $expected) {
    return (Mh-Result $expected)
  }
  return (Mh-Result 'unknown' 'unconfirmed')
}
`

export const taskProgram = taskPolicy + String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
function Find-MhTask($name) {
  try { return $folder.GetTask($name) }
  catch {
    for ($cause = $_.Exception; $cause; $cause = $cause.InnerException) {
      if ($cause.HResult -eq -2147024894) { return $null }
    }
    throw
  }
}
function New-MhTask($name, $request, $sid) {
  $definition = $service.NewTask(0)
  $definition.RegistrationInfo.Description = $request.marker
  $definition.Principal.Id = 'CurrentUser'
  $definition.Principal.UserId = $sid
  $definition.Principal.LogonType = 3
  $definition.Principal.RunLevel = 0
  $definition.Settings.Enabled = $true
  $definition.Settings.StartWhenAvailable = $true
  $definition.Settings.DisallowStartIfOnBatteries = $false
  $definition.Settings.StopIfGoingOnBatteries = $false
  $definition.Settings.MultipleInstances = 2

  $repeat = $definition.Triggers.Create(1)
  $repeat.Enabled = $true
  $repeat.StartBoundary = [DateTime]::Now.AddMinutes(1).ToString('yyyy-MM-ddTHH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
  $repeat.Repetition.Interval = 'PT5M'
  $logon = $definition.Triggers.Create(9)
  $logon.Enabled = $true
  $logon.UserId = $sid

  $definition.Actions.Context = 'CurrentUser'
  $exec = $definition.Actions.Create(0)
  $exec.Path = $request.executable
  $exec.Arguments = $request.arguments
  $exec.WorkingDirectory = $request.workingDirectory
  # TASK_CREATE and TASK_LOGON_INTERACTIVE_TOKEN. Windows assigns the task ACL.
  $null = $folder.RegisterTaskDefinition($name, $definition, 2, $sid, $null, 3, $null)
}
function Remove-MhTask($name) {
  $folder.DeleteTask($name, 0)
}
try {
  $request = $env:MEMORY_HUB_BACKUP_TASK_REQUEST | ConvertFrom-Json
  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $name = 'Memory Hub Backup ' + $sid + ' ' + $request.instance
  $service = New-Object -ComObject 'Schedule.Service'
  $service.Connect()
  $folder = $service.GetFolder('\')
  $result = Invoke-MhTask $request $sid $name
} catch {
  $reason = 'scheduler'
  for ($cause = $_.Exception; $cause; $cause = $cause.InnerException) {
    if ($cause.HResult -eq -2147024891) { $reason = 'denied'; break }
  }
  $result = Mh-Result 'unknown' $reason
}
$result | ConvertTo-Json -Compress
`