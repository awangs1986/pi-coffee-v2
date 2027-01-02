// No discovery, LAN broadcast or daemon. Pin the exact
// TLS connection *before* disclosing the grant. Never follow redirects.
export const posixCommand = `python3 -I -c '
import hashlib, http.client, json, os, ssl, stat, sys, tempfile
p = json.load(sys.stdin)
path = p["remote"]
folder = os.path.dirname(path)
if os.path.realpath(folder) != folder or (p["send"] and os.path.lexists(path)):
    sys.exit(1)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE
c = http.client.HTTPSConnection(p["host"], p["port"], timeout=10, context=ctx)
c.connect()
c.auto_open = False
if hashlib.sha256(c.sock.getpeercert(True)).hexdigest() != p["fingerprint"]:
    sys.exit(1)
headers = {"Authorization": "Bearer " + p["ticket"]}
if not p["send"]:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as src:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != p["bytes"]:
            sys.exit(1)
        h = hashlib.sha256()
        for b in iter(lambda: src.read(65536), b""):
            h.update(b)
        if h.hexdigest() != p["sha256"]:
            sys.exit(1)
        src.seek(0)
        headers["Content-Length"] = str(info.st_size)
        c.request("POST", p["path"], src, headers)
        if c.getresponse().status != 204:
            sys.exit(1)
        print(h.hexdigest())
        sys.exit(0)
c.request("GET", p["path"], headers=headers)
r = c.getresponse()
if r.status != 200 or r.length != p["bytes"]:
    sys.exit(1)
h = hashlib.sha256()
with tempfile.NamedTemporaryFile(dir=folder, delete=False) as out:
    try:
        while True:
            b = r.read(65536)
            if not b:
                break
            out.write(b)
            h.update(b)
        out.close()
        if h.hexdigest() != p["sha256"] or os.stat(out.name).st_size != p["bytes"]:
            sys.exit(1)
        os.link(out.name, path)
        c.request("POST", p["path"], headers={"Authorization": "Bearer " + r.getheader("X-Coffee-Receipt")})
        if c.getresponse().status != 204:
            sys.exit(1)
        print(h.hexdigest())
    finally:
        os.unlink(out.name)
'`;

// Stay within cmd.exe's encoded PowerShell limit. curl gets a private header
// on stdin. Disable curlrc, proxies and redirects. Require the SSH-delivered
// SPKI pin even on machines that don't trust the Host's internal CA.
export const windowsCommand = String.raw`
$ErrorActionPreference='Stop'
$p=[IO.StreamReader]::new([Console]::OpenStandardInput(),[Text.Encoding]::UTF8).ReadToEnd()|ConvertFrom-Json
$f=$p.remote
$curl=Join-Path $env:SystemRoot 'System32\curl.exe'
if(![IO.File]::Exists($curl)){exit 127}
function copyBytes($token){
 "Authorization: Bearer $token" | & $curl -q --silent --fail --insecure --pinnedpubkey $p.pin --noproxy '*' --proto '=https' --connect-timeout 10 --max-time 120 --header '@-' @args $p.url
 if($LASTEXITCODE){exit $LASTEXITCODE}
}
function verifyFile($path){
 $i=Get-Item -LiteralPath $path -Force
 if($i.PSIsContainer -or $i.LinkType -or ($i.Attributes -band 1024) -or $i.Length -ne $p.bytes){throw 'unsafe'}
 if((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $p.sha256){throw 'hash'}
}
$d=[IO.DirectoryInfo]::new([IO.Path]::GetDirectoryName($f))
while($d){
 if(!$d.Exists -or ($d.Attributes -band 1024)){throw 'folder'}
 $d=$d.Parent
}
if($p.send){
 if(Test-Path -LiteralPath $f){throw 'exists'}
 $tmp=$f+'.'+[guid]::NewGuid()
 try{
  $headers=copyBytes $p.ticket '-D' '-' '-o' $tmp
  verifyFile $tmp
  $ack=$headers|Where-Object {$_ -match '^X-Coffee-Receipt: [0-9a-f]{64}$'}
  if(!$ack){throw 'receipt'}
  [IO.File]::Move($tmp,$f)
  copyBytes ($ack.Split(' ')[1]) '-X' POST
 }finally{[IO.File]::Delete($tmp)}
}else{
 verifyFile $f
 copyBytes $p.ticket '-X' POST '-T' $f
}
`;
