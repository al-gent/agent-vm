"""Prepare the operator's files. Called under the installer's exclusive lock."""
import base64
import json
import os
import secrets
import tempfile
from pathlib import Path

home = Path.home()
state = home / ".config/agent-vm"
profile = home / ".pi/agent"
os.umask(0o077)


def write(path, value):
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as out:
        out.write(value)
    os.replace(out.name, path)


def update(path, change):
    value = json.loads(path.read_text()) if path.exists() else {}
    change(value)
    write(path, json.dumps(value, indent=2) + "\n")


env = state / ".env"
if not env.exists():
    values = {name: secrets.token_hex(32) for name in (
        "POSTGRES_PASSWORD", "CLICKHOUSE_PASSWORD", "REDIS_AUTH", "MINIO_ROOT_PASSWORD",
        "SALT", "ENCRYPTION_KEY", "NEXTAUTH_SECRET", "LANGFUSE_PASSWORD",
    )}
    public = "pk-lf-" + secrets.token_hex(20)
    secret = "sk-lf-" + secrets.token_hex(32)
    basic = base64.b64encode(f"{public}:{secret}".encode()).decode()
    values.update(LANGFUSE_PUBLIC_KEY=public, LANGFUSE_SECRET_KEY=secret,
                  LANGFUSE_AUTHORIZATION=f"Basic {basic}")
    write(env, "".join(f"{key}={value}\n" for key, value in values.items()))

def defaults(settings):
    if settings.get("defaultProvider") != "openai-codex":
        settings.update(defaultProvider="openai-codex", defaultModel="gpt-5.6-luna")
    else:
        settings.setdefault("defaultModel", "gpt-5.6-luna")


update(profile / "settings.json", defaults)
update(profile / "mcp.json", lambda v: v.setdefault("mcpServers", {}).update(executor={
    "url": "http://127.0.0.1:4400/mcp",
    "headers": {"Authorization": "!cat " + str(state / "pi-authorization")},
    "exposure": "direct",
    "description": "Search and describe connected app tools, then call them.",
}))
