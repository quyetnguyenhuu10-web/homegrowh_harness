param([Parameter(Mandatory=$true)][string]$Path)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$stream = $null
$operation = 'open'
function Reply($value) {
    [Console]::WriteLine((ConvertTo-Json -Depth 30 -Compress -InputObject $value))
    [Console]::Out.Flush()
}
try {
    # The kernel owns this exclusive lock for the lifetime of this handle.
    $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    Reply @{value=$true; error=$null}
    while ($null -ne ($line = [Console]::ReadLine())) {
        $request = ConvertFrom-Json -InputObject $line
        $operation = $request.operation
        if ($operation -eq 'close') {
            $stream.Dispose()
            $stream = $null
            Reply @{value=$true; error=$null}
            break
        } elseif ($operation -eq 'read') {
            $stream.Position = 0
            $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8, $true, 4096, $true)
            try { $text = $reader.ReadToEnd() } finally { $reader.Dispose() }
            Reply @{value=$text; error=$null}
        } elseif ($operation -eq 'write') {
            $bytes = [Text.Encoding]::UTF8.GetBytes($request.text)
            $stream.Position = 0
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.SetLength($bytes.Length)
            $stream.Flush($true)
            Reply @{value=$true; error=$null}
        } else {
            throw [ArgumentException]::new('Unsupported file operation')
        }
    }
} catch {
    $exception = $_.Exception
    $causes = @()
    $inner = $exception.InnerException
    if ($null -ne $inner) {
        $causes += @{source='file_lock'; operation=$operation; type='system_error'; message=$inner.Message;
            data=@(@{path=$Path; hresult=$inner.HResult; exception_type=$inner.GetType().FullName}); causes=@()}
    }
    Reply @{value=$null; error=@{source='file_lock'; operation=$operation; type='system_error';
        message=$exception.Message; data=@(@{path=$Path; api='FileStream'; hresult=$exception.HResult;
        exception_type=$exception.GetType().FullName}); causes=$causes}}
} finally {
    if ($null -ne $stream) { $stream.Dispose() }
}
