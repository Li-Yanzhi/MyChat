"""Generate ignored, build-time URL constants for desktop clients."""
import os
from pathlib import Path
import re
import sys

host = os.environ.get("MYCHAT_HOST", "").strip().lower()
if (not 3 <= len(host) <= 253 or "." not in host or
        not all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                for label in host.split("."))):
    sys.exit("Set MYCHAT_HOST to a hostname such as chat.example.com")
url = f"https://{host}/"
if sys.argv[1] == "mac":
    Path("build").mkdir(exist_ok=True)
    Path("build/ServerUrl.swift").write_text(f'let serverURL = "{url}"\n')
elif sys.argv[1] == "windows":
    Path("clients", "desktop", "windows", "ServerUrl.g.cs").write_text(
        'internal static class ServerUrl { public const string Home = "' + url + '"; }\n')
else:
    sys.exit("Expected mac or windows")
