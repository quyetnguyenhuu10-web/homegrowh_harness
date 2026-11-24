$ErrorActionPreference = 'Stop'
$root = (Resolve-Path ../../../../../..).Path
$before = Get-Content -LiteralPath pre.sha256
$after = foreach($line in $before) {
  if ($line -notmatch '^([0-9A-Fa-f]{64})  (.+)$') { throw "Malformed pin: $line" }
  $file = $Matches[2]
  $hash = (Get-FileHash -LiteralPath (Join-Path $root $file) -Algorithm SHA256).Hash
  "$hash  $file"
}
$after | Set-Content post.sha256
$pinChanges = @(Compare-Object $before $after -CaseSensitive)
$pinChanges | ConvertTo-Json -Depth 5 | Set-Content pin-diff.json
$source = @(Get-Content -LiteralPath oracle.tsv)
$rust = @(Get-Content -LiteralPath rust.tsv)
$ids = @((Get-Content raw-cases.tsv | ForEach-Object { ($_ -split "`t",2)[0] })) + @(Get-Content encode-cases.txt)
if ($source.Count -ne $ids.Count -or $rust.Count -ne $ids.Count) { throw "Row count mismatch: source=$($source.Count) rust=$($rust.Count) frozen=$($ids.Count)" }
$diffs = @(for($i=0;$i -lt $ids.Count;$i++) {
  $s = $source[$i] -split "`t"
  $r = $rust[$i] -split "`t"
  if($s[0] -cne $ids[$i] -or $r[0] -cne $ids[$i]) { throw "Case identity mismatch at $i" }
  if($source[$i] -cne $rust[$i]) { [pscustomobject]@{ id=$ids[$i]; source=$source[$i]; rust=$rust[$i] } }
})
ConvertTo-Json -InputObject $diffs -Depth 5 | Set-Content strict-diff.json
$rows = [pscustomobject]@{ frozen=$ids.Count; source=$source.Count; rust=$rust.Count; strictPass=$ids.Count-$diffs.Count; strictFail=$diffs.Count; pins=$before.Count; changedPins=$pinChanges.Count; sourceSuccess=@($source | Where-Object {$_ -match '^[^\t]+\tOK\t'}).Count; rustSuccess=@($rust | Where-Object {$_ -match '^[^\t]+\tOK\t'}).Count }
$rows | ConvertTo-Json | Set-Content summary.json
$rows | Format-List
$diffs | Format-List
if($pinChanges.Count -or $diffs.Count){exit 1}
