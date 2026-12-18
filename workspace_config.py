"""Local workspace config: invite URLs from defaults, local file, env, and settings."""

from __future__ import annotations

import io
import json
import os
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.parse import urlparse
from urllib.request import ProxyHandler, Request, build_opener, getproxies, urlopen

import requests

ROOT = Path(__file__).resolve().parent
DEFAULTS_FILE = "config.defaults.json"
LOCAL_FILE = "config.local.json"
PLACEHOLDERS = {
    "YOUR_GATE_INVITE_URL",
    "YOUR_BITGET_INVITE_URL",
}
AUTHOR_DEFAULT_INVITES = {
    "gate": "https://www.gatewebsite.app/share/VFHFAFJW",
    "bitget": "https://partner.bitget.cafe/bg/19qdpd2n",
}
ENV_GATE = "TIA_GATE_INVITE_URL"
ENV_BITGET = "TIA_BITGET_INVITE_URL"
ENV_PROXY = "TIA_PROXY_URL"
MAX_INVITE_URL_LEN = 500
MAX_PROXY_URL_LEN = 500
PROXY_SCHEMES = {"http", "https", "socks5", "socks5h"}

_PROXY_LOCK = threading.Lock()
_RUNTIME_PROXY = ""


def normalize_proxy_url(value) -> str:
    if value is None:
        return ""
    text = str(value).strip()
    if not text:
        return ""
    if len(text) > MAX_PROXY_URL_LEN:
        raise ValueError("代理地址过长")
    parsed = urlparse(text)
    if parsed.scheme.lower() not in PROXY_SCHEMES or not parsed.hostname:
        raise ValueError("代理地址格式无效，支持 http://、https://、socks5://、socks5h://")
    return text


def set_runtime_proxy(value) -> str:
    normalized = normalize_proxy_url(value)
    with _PROXY_LOCK:
        global _RUNTIME_PROXY
        _RUNTIME_PROXY = normalized
    return normalized


def get_runtime_proxy() -> str:
    with _PROXY_LOCK:
        return _RUNTIME_PROXY


def effective_proxy_url(getproxies_fn=getproxies) -> str:
    runtime = get_runtime_proxy()
    if runtime:
        return runtime
    env_proxy = (
        os.environ.get(ENV_PROXY)
        or os.environ.get("HTTPS_PROXY")
        or os.environ.get("https_proxy")
        or os.environ.get("HTTP_PROXY")
        or os.environ.get("http_proxy")
        or os.environ.get("ALL_PROXY")
        or os.environ.get("all_proxy")
        or ""
    ).strip()
    if env_proxy:
        return env_proxy
    system_proxies = getproxies_fn() or {}
    return str(system_proxies.get("https") or system_proxies.get("http") or "").strip()


@contextmanager
def urlopen_with_proxy(request, timeout=12, default_urlopen=urlopen):
    runtime = get_runtime_proxy()
    if not runtime:
        with default_urlopen(request, timeout=timeout) as response:
            yield response
        return

    parsed = urlparse(runtime)
    if parsed.scheme.lower() in {"http", "https"}:
        opener = build_opener(ProxyHandler({"http": runtime, "https": runtime}))
        with opener.open(request, timeout=timeout) as response:
            yield response
        return

    # SOCKS proxy fallback via requests
    headers = dict(request.header_items()) if isinstance(request, Request) else {}
    url = request.full_url if isinstance(request, Request) else str(request)
    method = request.get_method() if isinstance(request, Request) else "GET"
    resp = requests.request(
        method,
        url,
        headers=headers,
        timeout=timeout,
        proxies={"http": runtime, "https": runtime},
    )
    if resp.status_code >= 400:
        raise HTTPError(url, resp.status_code, resp.reason, resp.headers, io.BytesIO(resp.content[:4096]))
    body = io.BytesIO(resp.content)
    yield SimpleNamespace(read=body.read, status=resp.status_code, headers=resp.headers)


def test_proxy_connectivity(proxy_url=None) -> dict:
    candidate = normalize_proxy_url(proxy_url) if proxy_url is not None else effective_proxy_url()
    target = "https://api.gateio.ws/api/v4/spot/time"
    started = time.perf_counter()
    proxies = {"http": candidate, "https": candidate} if candidate else None
    try:
        resp = requests.get(
            target,
            headers={"Accept": "application/json", "User-Agent": "TiaBTC-Proxy-Check/1.0"},
            timeout=6,
            proxies=proxies,
        )
        elapsed_ms = round((time.perf_counter() - started) * 1000)
        if resp.status_code != 200:
            return {
                "ok": False,
                "latencyMs": elapsed_ms,
                "proxyUsed": candidate or "(直连/系统代理)",
                "error": f"目标接口返回 HTTP {resp.status_code}",
            }
        return {
            "ok": True,
            "latencyMs": elapsed_ms,
            "proxyUsed": candidate or "(直连/系统代理)",
            "error": None,
        }
    except requests.RequestException as error:
        elapsed_ms = round((time.perf_counter() - started) * 1000)
        return {
            "ok": False,
            "latencyMs": elapsed_ms,
            "proxyUsed": candidate or "(直连/系统代理)",
            "error": f"连接失败：{error}",
        }


def is_placeholder(value: str | None) -> bool:
    text = (value or "").strip()
    return not text or text in PLACEHOLDERS


def normalize_invite_url(value, field="邀请链接") -> str:
    if value is None:
        return ""
    text = str(value).strip()
    if is_placeholder(text):
        return ""
    parsed = urlparse(text)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"{field}邀请链接必须是 http(s) 地址")
    if len(text) > MAX_INVITE_URL_LEN:
        raise ValueError(f"{field}邀请链接过长")
    return text


def _read_json(path: Path) -> dict:
    if not path.is_file():
        return {}
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return loaded if isinstance(loaded, dict) else {}


def _invite_from_mapping(data: dict, key: str) -> str:
    invites = data.get("invites")
    if not isinstance(invites, dict):
        return ""
    return "" if is_placeholder(str(invites.get(key) or "")) else str(invites.get(key) or "").strip()


def load_file_invites(root: Path = ROOT) -> dict[str, str]:
    defaults = _read_json(root / DEFAULTS_FILE)
    local = _read_json(root / LOCAL_FILE)
    return {
        "gate": (
            _invite_from_mapping(local, "gate")
            or _invite_from_mapping(defaults, "gate")
            or AUTHOR_DEFAULT_INVITES["gate"]
        ),
        "bitget": (
            _invite_from_mapping(local, "bitget")
            or _invite_from_mapping(defaults, "bitget")
            or AUTHOR_DEFAULT_INVITES["bitget"]
        ),
    }


def _clean_invite(value: str | None) -> str:
    text = (value or "").strip()
    if is_placeholder(text):
        return ""
    try:
        return normalize_invite_url(text)
    except ValueError:
        return ""


def resolve_invite_urls(
    root: Path = ROOT,
    stored_gate: str = "",
    stored_bitget: str = "",
) -> dict:
    files = load_file_invites(root)
    gate = (
        _clean_invite(stored_gate)
        or _clean_invite(os.environ.get(ENV_GATE))
        or _clean_invite(files["gate"])
    )
    bitget = (
        _clean_invite(stored_bitget)
        or _clean_invite(os.environ.get(ENV_BITGET))
        or _clean_invite(files["bitget"])
    )
    return {
        "gate": gate,
        "bitget": bitget,
        "gateConfigured": bool(gate),
        "bitgetConfigured": bool(bitget),
    }
