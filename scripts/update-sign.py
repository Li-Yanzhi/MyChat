"""Generate a per-publisher key once. Only public material goes into the apps."""
import os
from pathlib import Path
import subprocess
import sys

os.umask(0o077)
key = Path(os.getenv("MYCHAT_SIGNING_KEY", Path.home()/".config"/"mychat-release"/"update.pem"))
build = Path("build")
build.mkdir(exist_ok=True)
def openssl(*args, data=None):
    return subprocess.check_output(["openssl", *args], input=data)

if sys.argv[1] == "init":
    key.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with key.open("xb") as f:
        f.write(openssl("genrsa", "3072"))
    print("Keep a secure backup of your update key. Never publish it.")
    sys.exit()
if not key.is_file():
    sys.exit("First run python3 scripts/update-sign.py init or set MYCHAT_SIGNING_KEY")
if sys.argv[1]=="mac":
    (build/"update.der").write_bytes(openssl("rsa","-in",key,"-RSAPublicKey_out","-outform","DER"))
elif sys.argv[1]=="windows":
    modulus = openssl("rsa","-in",key,"-modulus","-noout").decode().strip().split("=")[1]
    (build/"update.modulus").write_bytes(bytes.fromhex(modulus))
else:
    version=sys.argv[2]
    for name in sys.argv[3:]:
        path=Path("dist")/name
        payload=(version+"\n"+name+"\n").encode()+path.read_bytes()
        sig=openssl("dgst","-sha256","-sign",key,data=payload)
        output=path.with_suffix(path.suffix+".sig")
        output.write_bytes(sig)
        output.chmod(0o644)
