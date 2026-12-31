"""Create a project for the RSPi workbench. No network or credentials required."""
import argparse
import json
import re
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent


def endpoint(value):
    url = urlsplit(value)
    if (url.scheme not in {"http", "https"} or not url.hostname or url.username is not None
            or url.query or url.fragment or any(c in value for c in "$!\\ \r\n\t")):
        raise ValueError("Use a DORA HTTP(S) base URL without credentials, query or fragment")
    if url.port == 0:
        raise ValueError("Invalid server port")
    return value.rstrip("/")


def token_name(value):
    if not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", value):
        raise ValueError("Specify the environment variable name, never its value")
    return value


def connectors(base_url, token_env):
    base = endpoint(base_url)
    config = json.loads((HERE / "mcp.example.json").read_text(encoding="utf-8"))
    for server in config["mcpServers"].values():
        server["url"] = base + urlsplit(server["url"]).path
        if token_env:
            server["headers"] = {"Authorization": "Bearer ${%s}" % token_name(token_env)}
    return config


def prepare(workspace, base_url, token_env=None, upload_root=None):
    config = connectors(base_url, token_env)
    if upload_root is not None and (
            not isinstance(upload_root, str) or not upload_root.startswith("/") or upload_root.startswith("//")
            or ".." in upload_root.split("/") or not upload_root.strip("/")
            or any(ord(c) < 32 or ord(c) == 127 or c in "\\?#" for c in upload_root)):
        raise ValueError("Use an absolute server-side upload directory")
    workspace = workspace.expanduser().absolute()
    workspace.mkdir(mode=0o700, parents=True, exist_ok=False)
    project = workspace / ".pi"
    project.mkdir(mode=0o700)
    (workspace / "inputs").mkdir()
    (workspace / "outputs").mkdir()
    settings = {"extensions": [str(HERE / "review.mjs")]}
    for name, data in (("mcp.json", config), ("settings.json", settings),
                       ("building-review.json", {"uploadRoot": upload_root})):
        with (project / name).open("x", encoding="utf-8") as stream:
            json.dump(data, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
    (project / "APPEND_SYSTEM.md").write_bytes((HERE / "SCENARIO.md").read_bytes())
    return workspace


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, required=True, help="New directory only")
    parser.add_argument("--base-url", required=True, help="DORA root URL before /review/mcp")
    parser.add_argument("--token-env", help="Optional bearer token environment variable name")
    parser.add_argument("--upload-root", help="Remote directory for servers using /work/jobs/uploads/ aliases")
    args = parser.parse_args()
    print(prepare(args.workspace, args.base_url, args.token_env, args.upload_root))
