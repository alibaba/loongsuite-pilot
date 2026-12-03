$ErrorActionPreference='Stop'
$resource=$env:GITHUB_WORKSPACE
$state=Join-Path $env:RUNNER_TEMP 'pr755-win32-evidence'
New-Item -Type Directory $state -Force | Out-Null
$groups=@('before','after','after','before','before','after')
$agents=@('claude-code','pi-coding-agent','dsh','hermes-agent','qoder-cn-trace')
for($i=0;$i -lt $groups.Count;$i++) {
  $group=$groups[$i]
  $binaryRoot=Join-Path $env:RUNNER_TEMP "pr755-$group"
  $exe = (Get-ChildItem $binaryRoot -Filter loongsuite-pilot.exe -Recurse | Select-Object -First 1).FullName
  if (!(Test-Path (Join-Path (Split-Path $exe) 'loongsuite_pilot.dll'))) { throw 'Expected co-packaged DLL' }
  $run=Join-Path $state "$i-$group"
  $testHome=Join-Path $run 'home'; $data=Join-Path $run 'data'
  $local=Join-Path $testHome 'AppData\Local'; $roam=Join-Path $testHome 'AppData\Roaming'
  New-Item -Type Directory $testHome,$data,$local,$roam -Force | Out-Null
  $config=Join-Path $data 'config.json'
  @{
    enabled=$true; dataDir=$data; userId='idle-fixture'; collectTrace=$false;
    autoUpdate=@{enabled=$false}; pipeline=@{enabled=$false}; enableDashboard=$false;
    fileCollection=@{enabled=$false}; interceptor=@{mode='none'};
    hookWatchdog=@{enabled=$false}; selfMonitoring=@{enabled=$false}
  } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $config -Encoding utf8NoBOM
  $vars=@{HOME=$testHome; USERPROFILE=$testHome; LOCALAPPDATA=$local; APPDATA=$roam;
    HOMEDRIVE=(Split-Path -Qualifier $testHome); HOMEPATH=$testHome.Substring(2);
    PATH="$env:SystemRoot\System32;$env:SystemRoot";
    LOONGSUITE_PILOT_DATA_DIR=$data; LOONGSUITE_PILOT_RESOURCE_ROOT=$resource;
    LOONGSUITE_PILOT_CACHE_DIR=(Join-Path $run 'cache'); AGENT_DATA_COLLECTION_CONFIG=$config}
  $p=Start-Process -PassThru -FilePath $exe -ArgumentList 'run' -WorkingDirectory $run -Environment $vars -RedirectStandardOutput (Join-Path $run 'stdout.log') -RedirectStandardError (Join-Path $run 'stderr.log')
  try {
    $heartbeat=Join-Path $data 'logs/runtime.json'
    for($j=0;$j -lt 80 -and !(Test-Path $heartbeat) -and !$p.HasExited;$j++) { Start-Sleep -Milliseconds 250 }
    if(!$p.HasExited -and (Test-Path $heartbeat)) { Start-Sleep -Seconds 5 } else {
      Get-Content (Join-Path $run 'stderr.log') -ErrorAction SilentlyContinue | Select-Object -Last 15
      throw "No runtime heartbeat for ${group}; process exit: $($p.ExitCode)"
    }
    $watch=[Diagnostics.Stopwatch]::StartNew()
    $p.Refresh(); $baseCpu=$p.TotalProcessorTime.TotalMilliseconds
    $resources=@(while($watch.Elapsed.TotalSeconds -lt 30) {
      $p.Refresh()
      if($p.HasExited) { throw "${group} collector stopped during sampling" }
      [pscustomobject]@{Threads=$p.Threads.Count;VirtualMiB=$p.VirtualMemorySize64/1MB; RssMiB=$p.WorkingSet64/1MB}
      Start-Sleep -Milliseconds 250
    })
    $p.Refresh()
    $cpu=100*($p.TotalProcessorTime.TotalMilliseconds-$baseCpu)/$watch.Elapsed.TotalMilliseconds
    $count=@(Get-ChildItem (Join-Path $data 'state') -Directory -Filter 'standalone-*-sdk' | Where-Object {
      (Test-Path (Join-Path $_.FullName 'outbox/delivery.sqlite')) -and ($_.Name.Replace('standalone-','').Replace('-sdk','') -in $agents)
    })
    $summary=[ordered]@{
      build=$group;sample=$i;elapsed_sec=$watch.Elapsed.TotalSeconds;
      mean_cpu_1core_percent=$cpu;mean_threads=($resources|Measure-Object Threads -Average).Average;
      peak_threads=($resources|Measure-Object Threads -Maximum).Maximum;
      mean_win32_va_mib=($resources|Measure-Object VirtualMiB -Average).Average;
      mean_rss_mib=($resources|Measure-Object RssMiB -Average).Average;
      live_wave2_sdk_outboxes=@($count.Name);os=[Environment]::OSVersion.VersionString;
      binary_sha256=(Get-FileHash -Algorithm SHA256 $exe).Hash;
      dll_sha256=(Get-FileHash -Algorithm SHA256 (Join-Path (Split-Path $exe) 'loongsuite_pilot.dll')).Hash
    }
    $summary | ConvertTo-Json -Compress | Tee-Object -FilePath (Join-Path $state "$i-$group.json")
    if($group -eq 'after' -and $count.Count -ne 0) { throw 'Uninstalled migration agents started SDK workers' }
    if($group -eq 'before' -and $count.Count -ne $agents.Count) { throw 'Baseline did not reproduce the five idle SDK workers' }
  } finally {
    if(!$p.HasExited) { Stop-Process -Id $p.Id -Force }
  }
}
