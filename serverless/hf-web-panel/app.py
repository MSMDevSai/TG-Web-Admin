"""
Web bridge for the Telegram Serverless panel
============================================

The serverless platform only accepts ``POST /api/<name>`` when the request
carries ``Authorization: TMA <base64(initData)>`` where ``initData`` is signed
with the bot token. A normal browser cannot produce that signature, so this
tiny service sits in front of the same panel and:

  * serves the panel's static files from the serverless origin (GET passthrough),
  * authenticates the browser with the panel's *own* username/password
    (``/api/login``, stored as ``TG_SESSION`` by the UI),
  * signs a fresh ``initData`` for the logged-in panel user's Telegram id and
    forwards every other ``/api/*`` call to the serverless origin.

The bot token never leaves this process. Deploy it as a **private** Hugging Face
**Gradio SDK Space** (ZeroGPU hardware works too). The process is a plain FastAPI
app: a small status page lives at ``/gradio`` and the panel proxy is served at
``/``; see README.md.
"""

from __future__ import annotations

import os

# SSR mode puts a Node server in front of the port, which would hide our routes.
os.environ.setdefault("GRADIO_SSR_MODE", "False")

# ZeroGPU: `spaces` must be imported before torch/gradio-heavy imports.
import spaces

import base64
import hashlib
import hmac
import json
import re
import time
from typing import Optional
from urllib.parse import quote, urlencode

import httpx
import gradio as gr
import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, Response

# ─────────────────────────────── configuration ──────────────────────────────

BOT_TOKEN = os.environ.get("BOT_TOKEN", "").strip()
ORIGIN = os.environ.get("SERVERLESS_ORIGIN", "https://app8813333912.tgcloud.ai").rstrip("/")

# Preferred auth path: the platform's own privileged `/run` API (the one
# `tgcloud run` uses). It executes an endpoint with a trusted `ctx`, so the
# bridge does not have to forge `initData` (which the origin rejects — it
# verifies Telegram's Ed25519 signature, not just the bot-token HMAC).
# Format: "app<id>:<secret>" (the token saved in .tgcloud/credentials).
PLATFORM_TOKEN = os.environ.get("TGCLOUD_TOKEN", "").strip()
APP_ID = (os.environ.get("TGCLOUD_APP_ID", "").strip()
          or (PLATFORM_TOKEN.split(":", 1)[0] if ":" in PLATFORM_TOKEN else ""))
if not APP_ID:
    _m = re.match(r"https?://(app\d+)\.", ORIGIN)
    APP_ID = _m.group(1) if _m else ""
RUN_URL = f"https://cloud.telegram.org/{APP_ID}/manage/run" if APP_ID else ""
GET_URL = f"https://cloud.telegram.org/{APP_ID}/manage/get" if APP_ID else ""
SOURCES_TTL = 60              # seconds; refresh the deployed source map

# Any Telegram id can sign/verify the proxy's own calls (login / me / reset);
# it does not need to be a member. Membership is checked per logged-in user via
# the panel's `boot` endpoint right after a successful login.
SIGNER_ID = int(os.environ.get("PROXY_TELEGRAM_ID", "111111111") or 111111111)

# The bot the serverless app belongs to. `initData` is signed with that bot's
# token, so a token from *any other* bot makes the origin answer 401 to every
# call. `/healthz` compares the configured token against these values.
EXPECTED_BOT_ID = int(os.environ.get("EXPECTED_BOT_ID", "8813333912") or 0)
EXPECTED_BOT_USERNAME = os.environ.get("EXPECTED_BOT_USERNAME", "saidevai_Bot").lstrip("@")

SESSION_TTL = 15              # seconds; short so an admin reset/revoke takes effect quickly
LOGIN_LIMIT_PER_MIN = 12       # per client IP
HEALTH_TTL = 60                # seconds; cache the Telegram/origin probes
ENDPOINT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

PUBLIC_ENDPOINTS = {"login", "request_password_reset", "reset_password", "request_password_help"}

app = FastAPI(title="Telegram Serverless Web Bridge", docs_url=None, redoc_url=None)
client = httpx.AsyncClient(base_url=ORIGIN, timeout=45.0, follow_redirects=False)
tg_client = httpx.AsyncClient(timeout=20.0, follow_redirects=True)
platform = httpx.AsyncClient(timeout=90.0, follow_redirects=True)

# token -> (telegram id, cached-at timestamp, must_change)
_sessions: dict[str, tuple[int, float, bool]] = {}
_login_hits: dict[str, list[float]] = {}
_health_cache: dict = {}
_sources_cache: dict = {"data": None, "at": 0.0}


# ─────────────────────────────── initData signing ───────────────────────────

def make_init_data(user_id: int, first_name: str = "Web Panel") -> str:
    """Return a freshly signed initData string (telegram-web-app format).

    secret_key = HMAC_SHA256(key="WebAppData", msg=bot_token)
    hash       = HMAC_SHA256(key=secret_key, msg=data_check_string)
    """
    if not BOT_TOKEN:
        raise RuntimeError("BOT_TOKEN is not configured")

    user = {"id": int(user_id), "first_name": first_name, "language_code": "fa"}
    data = {
        "auth_date": str(int(time.time())),
        "user": json.dumps(user, separators=(",", ":"), ensure_ascii=False),
    }
    check_string = "\n".join(f"{k}={v}" for k, v in sorted(data.items()))
    secret = hmac.new(b"WebAppData", BOT_TOKEN.encode("utf-8"), hashlib.sha256).digest()
    data["hash"] = hmac.new(secret, check_string.encode("utf-8"), hashlib.sha256).hexdigest()
    # encodeURIComponent-style encoding (quote, not quote_plus) like Telegram's client
    return urlencode(data, quote_via=quote)


def auth_header(user_id: int) -> str:
    raw = make_init_data(user_id)
    return "TMA " + base64.b64encode(raw.encode("utf-8")).decode("ascii")


# ─────────────────────────────── helpers ────────────────────────────────────

def envelope_error(description: str, status: int = 400, code: str = "BRIDGE_ERROR") -> JSONResponse:
    return JSONResponse(
        {
            "ok": False,
            "description": description,
            "error_code": status,
            "error_type": "ENDPOINT_ERROR",
            "parameters": {"code": code},
        },
        status_code=status,
        headers={"cache-control": "no-store"},
    )


def _json_response(payload: dict, status: int = 200) -> JSONResponse:
    return JSONResponse(payload, status_code=status, headers={"cache-control": "no-store"})


def _forward(r: Optional[httpx.Response]) -> Response:
    if r is None:
        return envelope_error("ارتباط با سرورلس برقرار نشد.", 502, "ORIGIN_DOWN")
    return Response(
        content=r.content,
        status_code=r.status_code,
        headers={
            "content-type": r.headers.get("content-type", "application/json; charset=utf-8"),
            "cache-control": "no-store",
        },
    )


def _result(r: Optional[httpx.Response]) -> Optional[dict]:
    if r is None or r.status_code != 200:
        return None
    try:
        data = r.json()
    except Exception:
        return None
    return data.get("result") if isinstance(data, dict) else None


def _description(r: Optional[httpx.Response], fallback: str) -> str:
    if r is not None:
        try:
            data = r.json()
            if isinstance(data, dict) and isinstance(data.get("description"), str):
                return data["description"]
        except Exception:
            pass
    return fallback


_IMPORT_RE = re.compile(r"""from\s+['"](\.{1,2}/[^'"]+)['"]""")


def _module_closure(sources: dict, entry: str) -> dict:
    """The target endpoint plus its transitive relative imports (nothing else)."""
    out: dict[str, str] = {}
    stack = [entry]
    while stack:
        name = stack.pop()
        if name in out or name not in sources:
            continue
        out[name] = sources[name]
        base = name.rsplit("/", 1)[0] if "/" in name else ""
        for ref in _IMPORT_RE.findall(sources[name]):
            parts = (base.split("/") if base else []) + ref.split("/")
            norm: list[str] = []
            for p in parts:
                if p in ("", "."):
                    continue
                if p == "..":
                    if norm:
                        norm.pop()
                else:
                    norm.append(p)
            target = "/".join(norm)
            if target.endswith(".js"):
                target = target[:-3]
            stack.append(target)
    return out


async def _sources(force: bool = False) -> Optional[dict]:
    """Deployed module sources (GET /manage/get), cached for SOURCES_TTL."""
    if not PLATFORM_TOKEN or not GET_URL:
        return None
    cached = _sources_cache.get("data")
    if not force and cached and time.time() - _sources_cache.get("at", 0) < SOURCES_TTL:
        return cached
    try:
        r = await platform.get(GET_URL, headers={"Authorization": f"Bearer {PLATFORM_TOKEN}"})
        data = r.json()
    except Exception:
        return cached
    mods = (data.get("result") or {}).get("canonical_modules") if data.get("ok") else None
    if isinstance(mods, dict) and mods:
        _sources_cache["data"] = mods
        _sources_cache["at"] = time.time()
        return mods
    return cached


def _endpoint_message(desc: str) -> str:
    """Pull the EndpointError text out of a CODE_RUN_FAILED description."""
    m = re.search(r"EndpointError:\s*(.*?)\s*(?:\[[^\]]*\]|\n|$)", desc or "")
    return m.group(1) if m else (desc or "خطای سرورلس").split("\n")[0]


def _envelope(status: int, payload: dict) -> httpx.Response:
    return httpx.Response(status, json=payload)


async def _run_endpoint(name: str, payload: dict, user_id: int, retry: bool = True) -> Optional[httpx.Response]:
    """Run `endpoints/<name>` through the platform's privileged /run API."""
    sources = await _sources()
    if not sources:
        return None
    mod = f"endpoints/{name}"
    subset = _module_closure(sources, mod)
    if mod not in subset:
        sources = await _sources(force=True) or {}
        subset = _module_closure(sources, mod)
        if mod not in subset:
            return _envelope(404, {
                "ok": False, "description": f"اندپوینت «{name}» روی سرورلس پیدا نشد.",
                "error_code": 404, "error_type": "ENDPOINT_ERROR",
                "parameters": {"code": "MODULE_NOT_FOUND"},
            })
    body = {
        "module": mod,
        "sources": subset,
        "args": payload or {},
        "ctx": {"initData": {"user": {"id": int(user_id), "first_name": "Web Panel"}}},
    }
    try:
        r = await platform.post(RUN_URL, json=body,
                                headers={"Authorization": f"Bearer {PLATFORM_TOKEN}"})
        data = r.json()
    except Exception:
        return None

    if data.get("ok"):
        return _envelope(200, {"ok": True, "result": (data.get("result") or {}).get("result")})

    etype = data.get("error_type") or ""
    desc = data.get("description") or ""
    if etype == "MODULE_NOT_FOUND" and retry:
        await _sources(force=True)
        return await _run_endpoint(name, payload, user_id, retry=False)
    if etype == "CODE_RUN_FAILED":
        return _envelope(400, {
            "ok": False, "description": _endpoint_message(desc),
            "error_code": 400, "error_type": "ENDPOINT_ERROR",
            "parameters": {"code": "ENDPOINT_ERROR"},
        })
    return _envelope(502, {
        "ok": False, "description": desc or "پلتفرم پاسخ نداد.",
        "error_code": 502, "error_type": "PLATFORM_ERROR", "parameters": {},
    })


async def call_origin(name: str, payload: dict, user_id: int) -> Optional[httpx.Response]:
    if PLATFORM_TOKEN and RUN_URL:
        return await _run_endpoint(name, payload, user_id)
    try:
        return await client.post(
            f"/api/{name}",
            json=payload or {},
            headers={
                "Authorization": auth_header(user_id),
                "Content-Type": "application/json",
            },
        )
    except Exception:
        return None


async def _origin_accepts_init_data() -> Optional[bool]:
    """Probe that the origin actually runs our endpoints.

    `me` with a bogus token makes the endpoint run and answer 400 (SESSION_EXPIRED).
    With the TMA fallback the platform answers 401 *before* the endpoint runs when
    the bot token is wrong, so 400 means "endpoint ran".
    """
    r = await call_origin("me", {"token": "__bridge_healthcheck__"}, SIGNER_ID)
    if r is None:
        return None
    return r.status_code == 400


async def _bot_identity() -> Optional[dict]:
    """`getMe` for the configured token; None when the token is missing/invalid."""
    if not BOT_TOKEN:
        return None
    try:
        r = await tg_client.get(f"https://api.telegram.org/bot{BOT_TOKEN}/getMe")
        data = r.json()
    except Exception:
        return None
    return data.get("result") if isinstance(data, dict) and data.get("ok") else None


def _log_bot_identity() -> None:
    """Startup banner: make a wrong bot token impossible to miss in the logs."""
    mode = "run" if (PLATFORM_TOKEN and RUN_URL) else "tma"
    print(f"[web-bridge] auth_mode={mode} app_id={APP_ID or '?'} origin={ORIGIN}", flush=True)
    if not BOT_TOKEN:
        if not PLATFORM_TOKEN:
            print("[web-bridge] ERROR: BOT_TOKEN is empty — every /api call will fail with 401.", flush=True)
        return
    try:
        r = httpx.get(f"https://api.telegram.org/bot{BOT_TOKEN}/getMe", timeout=15.0)
        res = r.json().get("result") or {}
        uname, bid = res.get("username"), res.get("id")
        print(f"[web-bridge] bot=@{uname} (id={bid}) expected=@{EXPECTED_BOT_USERNAME} (id={EXPECTED_BOT_ID})", flush=True)
        if EXPECTED_BOT_ID and bid != EXPECTED_BOT_ID:
            print(
                f"[web-bridge] ERROR: BOT_TOKEN belongs to @{uname}, but the panel runs on "
                f"@{EXPECTED_BOT_USERNAME}. initData will never verify — every request gets 401. "
                f"Set BOT_TOKEN to @{EXPECTED_BOT_USERNAME}'s token from @BotFather.",
                flush=True,
            )
    except Exception as exc:  # noqa: BLE001
        print(f"[web-bridge] ERROR: could not verify BOT_TOKEN: {exc}", flush=True)


async def _read_json(request: Request) -> dict:
    try:
        body = await request.body()
        data = json.loads(body or b"{}")
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _client_ip(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for", "")
    return (fwd.split(",")[0].strip() if fwd else "") or (request.client.host if request.client else "?")


def _rate_limited(ip: str) -> bool:
    now = time.time()
    hits = [t for t in _login_hits.get(ip, []) if now - t < 60]
    _login_hits[ip] = hits
    if len(hits) >= LOGIN_LIMIT_PER_MIN:
        return True
    hits.append(now)
    return False


def _bearer(request: Request) -> str:
    raw = request.headers.get("authorization", "").strip()
    if raw.lower().startswith("bearer "):
        raw = raw[7:].strip()
    # The panel stores the raw session token; never forward this as the origin's
    # Authorization header (that one must be the signed initData).
    return "" if raw.lower().startswith("tma ") else raw


async def resolve_token(token: str) -> Optional[tuple]:
    """Map a panel session token to (telegram id, must_change) — cached, re-validated."""
    hit = _sessions.get(token)
    if hit and time.time() - hit[1] < SESSION_TTL:
        return hit[0], bool(hit[2])
    r = await call_origin("me", {"token": token}, SIGNER_ID)
    res = _result(r)
    if not res:
        _sessions.pop(token, None)
        return None
    tg = res.get("telegramId")
    if not tg:
        return None
    tg = int(tg)
    must_change = bool(res.get("must_change"))
    _sessions[token] = (tg, time.time(), must_change)
    return tg, must_change


async def _finish_login(result: dict) -> Response:
    """Validate that the panel user maps to a real panel member, then cache token."""
    token = result.get("token")
    tg = result.get("telegramId")
    if not token:
        return envelope_error("پاسخ ورود نامعتبر بود.", 502, "BAD_LOGIN_RESULT")
    if not tg:
        return envelope_error(
            "این کاربر پنل به آیدی عددی تلگرام وصل نیست. ادمین باید در ثبت کاربر، آیدی تلگرام را وارد کند.",
            403,
            "NO_TELEGRAM_ID",
        )
    tg = int(tg)

    # The panel decides permissions by the *Telegram member* role, not by the
    # panel user's role — check membership now and surface a useful message.
    boot = await call_origin("boot", {}, tg)
    if boot is None or boot.status_code != 200:
        desc = _description(boot, "این آیدی تلگرام عضو پنل نیست.")
        return envelope_error(f"{desc} (آیدی تلگرام: {tg})", 403, "NOT_A_MEMBER")

    boot_res = _result(boot) or {}
    me = boot_res.get("me") or {}
    if me.get("role"):
        result["role"] = me["role"]

    _sessions[token] = (tg, time.time(), bool(result.get("must_change")))
    return _json_response({"ok": True, "result": result})


# ─────────────────────────────── API proxy ──────────────────────────────────

@app.post("/api/{name}")
async def api_proxy(name: str, request: Request):
    if not ENDPOINT_RE.match(name):
        return envelope_error("نام اندپوینت نامعتبر است.", 400, "BAD_ENDPOINT")
    if not PLATFORM_TOKEN and not BOT_TOKEN:
        return envelope_error("نه TGCLOUD_TOKEN و نه BOT_TOKEN روی سرویس تنظیم نشده است.", 500, "NO_AUTH")

    payload = await _read_json(request)

    if name == "login":
        if _rate_limited(_client_ip(request)):
            return envelope_error("تلاش‌های ورود زیاد است؛ یک دقیقه بعد دوباره امتحان کنید.", 429, "RATE_LIMITED")
        r = await call_origin("login", payload, SIGNER_ID)
        if r is None or r.status_code != 200:
            return _forward(r)
        return await _finish_login(_result(r) or {})

    if name == "reset_password":
        if _rate_limited(_client_ip(request)):
            return envelope_error("تلاش‌های بازیابی زیاد است؛ یک دقیقه بعد دوباره امتحان کنید.", 429, "RATE_LIMITED")
        r = await call_origin("reset_password", payload, SIGNER_ID)
        if r is None or r.status_code != 200:
            return _forward(r)
        res = _result(r) or {}
        # A reset returns a session token; validate/cache it like a login.
        if res.get("token"):
            return await _finish_login(res)
        return _json_response({"ok": True, "result": res})

    if name == "request_password_reset":
        if _rate_limited(_client_ip(request)):
            return envelope_error("درخواست‌های بازیابی زیاد است؛ یک دقیقه بعد دوباره امتحان کنید.", 429, "RATE_LIMITED")
        r = await call_origin("request_password_reset", payload, SIGNER_ID)
        return _forward(r)

    if name == "request_password_help":
        if _rate_limited(_client_ip(request)):
            return envelope_error("درخواست‌های بازیابی زیاد است؛ یک دقیقه بعد دوباره امتحان کنید.", 429, "RATE_LIMITED")
        r = await call_origin("request_password_help", payload, SIGNER_ID)
        return _forward(r)

    if name == "me" and not payload.get("token"):
        return envelope_error("توکن جلسه لازم است.", 401, "UNAUTHORIZED")

    token = _bearer(request) or str(payload.get("token") or "")
    if not token:
        return envelope_error("ابتدا وارد شوید.", 401, "UNAUTHORIZED")

    # `me` resolves the token itself; everything else needs the mapped Telegram id.
    if name == "me":
        return _forward(await call_origin("me", {"token": token}, SIGNER_ID))

    resolved = await resolve_token(token)
    if not resolved:
        return envelope_error("جلسه منقضی شده است؛ دوباره وارد شوید.", 401, "SESSION_EXPIRED")
    tg, must_change = resolved

    # رمز موقت ادمین: تا تغییر رمز، فقط تغییر رمز/خروج/me مجاز است.
    if must_change and name not in {"change_password", "logout", "me"}:
        return envelope_error("ابتدا باید رمز موقت را عوض کنید.", 403, "MUST_CHANGE_PASSWORD")

    r = await call_origin(name, payload, tg)
    if name == "logout":
        _sessions.pop(token, None)
    elif name == "change_password" and r is not None and r.status_code == 200:
        # پس از تغییر رمز، نشست تازه صادر می‌شود و کش قدیمی (must_change=True)
        # باید بلافاصله دور ریخته شود تا کاربر پس از تغییر رمز قفل نشود.
        res = _result(r) or {}
        new_token = res.get("token")
        _sessions.pop(token, None)
        if new_token:
            _sessions[new_token] = (tg, time.time(), False)
    return _forward(r)


# ───────────────────────────── landing / status page ───────────────────────
# Plain status page; Gradio's own UI is never exposed (see the entrypoint below).

@app.get("/gradio", include_in_schema=False)
@app.get("/gradio/", include_in_schema=False)
async def landing():
    token_state = "✅ تنظیم شده" if BOT_TOKEN else "❌ تنظیم نشده (Secret را اضافه کنید)"
    bot = await _bot_identity()
    bot_line = f"@{bot.get('username')}" if bot else "❌ نامعتبر یا در دسترس نیست"
    warn = ""
    if bot and EXPECTED_BOT_ID and bot.get("id") != EXPECTED_BOT_ID:
        warn = (
            f"<p style='background:#fee2e2;color:#991b1b;padding:.8rem;border-radius:8px'>"
            f"⚠️ توکن ربات متعلق به <b>@{bot.get('username')}</b> است، اما پنل روی "
            f"<b>@{EXPECTED_BOT_USERNAME}</b> اجرا می‌شود؛ به همین دلیل همهٔ درخواست‌ها ۴۰۱ می‌گیرند. "
            f"توکن درست را از @BotFather بگیر.</p>"
        )
    html = f"""<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>پل پنل وب تلگرام</title>
<style>body{{font-family:system-ui,sans-serif;max-width:640px;margin:3rem auto;padding:0 1rem}}
a.b{{display:inline-block;padding:.8rem 1.6rem;border-radius:10px;background:#4f46e5;color:#fff;
font-weight:700;text-decoration:none}}</style></head><body>
<h1>🌐 پل پنل وب تلگرام</h1>
<p>این سرویس فقط یک <b>پل</b> است؛ پنل و داده‌ها روی Telegram Serverless می‌مانند.</p>
{warn}
<p><a class="b" href="/">ورود به پنل ←</a></p><hr>
<p><b>دامنهٔ سرورلس:</b> <code>{ORIGIN}</code><br>
<b>ربات:</b> {bot_line} (انتظار: <code>@{EXPECTED_BOT_USERNAME}</code>)<br>
<b>وضعیت توکن ربات:</b> {token_state}<br>
<b>سلامت سرویس:</b> <a href="/healthz">/healthz</a></p></body></html>"""
    return HTMLResponse(html)



# ─────────────────────────────── static proxy ───────────────────────────────

@app.get("/healthz")
async def healthz():
    now = time.time()
    cached = _health_cache.get("data")
    if not cached or now - cached[0] > HEALTH_TTL:
        bot = await _bot_identity()
        auth_ok = await _origin_accepts_init_data()
        cached = (now, bot, auth_ok)
        _health_cache["data"] = cached
    _, bot, auth_ok = cached

    bot_ok = bool(bot) and (not EXPECTED_BOT_ID or bot.get("id") == EXPECTED_BOT_ID)
    problem = None
    if auth_ok is not True:
        problem = (
            "پلتفرم اندپوینت را اجرا نکرد — TGCLOUD_TOKEN (توکن app<id>:<secret>) یا دسترسی /run را بررسی کن."
            if PLATFORM_TOKEN
            else "سرورلس امضای initData را رد می‌کند (۴۰۱) — TGCLOUD_TOKEN را تنظیم کن یا توکن ربات را بررسی کن."
        )
    elif not PLATFORM_TOKEN and not BOT_TOKEN:
        problem = "BOT_TOKEN تنظیم نشده است."
    elif not PLATFORM_TOKEN and bot is None:
        problem = "BOT_TOKEN نامعتبر است (getMe پاسخ نداد)."
    elif bot is not None and not bot_ok:
        problem = (
            f"BOT_TOKEN متعلق به @{bot.get('username')} است، اما پنل روی "
            f"@{EXPECTED_BOT_USERNAME} اجرا می‌شود."
        )

    return {
        "ok": problem is None,
        "auth_mode": "run" if (PLATFORM_TOKEN and RUN_URL) else "tma",
        "origin": ORIGIN,
        "platform_token_configured": bool(PLATFORM_TOKEN),
        "token_configured": bool(BOT_TOKEN),
        "bot_username": (bot or {}).get("username"),
        "bot_id": (bot or {}).get("id"),
        "expected_bot": f"@{EXPECTED_BOT_USERNAME}",
        "bot_matches_expected": bot_ok,
        "origin_accepts_init_data": auth_ok,
        "sources_modules": len(_sources_cache.get("data") or {}),
        "signer_id": SIGNER_ID,
        "problem": problem,
    }


@app.api_route("/{path:path}", methods=["GET", "HEAD"])
async def static_proxy(path: str, request: Request):
    if path == "api" or path.startswith("api/"):
        return envelope_error("متد پشتیبانی نمی‌شود.", 405, "METHOD_NOT_ALLOWED")
    if ".." in path.split("/"):
        return PlainTextResponse("bad path", status_code=400)

    target = "/" + path
    if request.url.query:
        target += "?" + request.url.query

    try:
        r = await client.get(target, headers={"accept": request.headers.get("accept", "*/*")})
    except Exception:
        return PlainTextResponse("web-bridge: serverless origin is unreachable", status_code=502)

    body = r.content
    ctype = r.headers.get("content-type", "application/octet-stream")

    # Let the panel UI know it is served through the bridge (login IS possible here).
    if "text/html" in ctype and b"__WEB_BRIDGE__" not in body:
        text = body.decode("utf-8", "replace")
        marker = "<script>window.__WEB_BRIDGE__=true;</script>"
        text = text.replace("</head>", marker + "</head>", 1) if "</head>" in text else marker + text
        body = text.encode("utf-8")

    headers = {
        "content-type": ctype,
        "cache-control": r.headers.get("cache-control", "no-cache"),
    }
    if r.headers.get("etag"):
        headers["etag"] = r.headers["etag"]
    return Response(content=body, status_code=r.status_code, headers=headers)


@app.on_event("startup")
async def _warn_missing_token():
    if not PLATFORM_TOKEN and not BOT_TOKEN:
        print("[web-bridge] WARNING: no TGCLOUD_TOKEN/BOT_TOKEN — API calls will fail.", flush=True)
    else:
        mode = "run" if (PLATFORM_TOKEN and RUN_URL) else "tma"
        print(f"[web-bridge] auth_mode={mode} origin={ORIGIN} signer_id={SIGNER_ID}", flush=True)


# ─────────────────────── Gradio (needed by ZeroGPU) + entrypoint ─────────────
# ZeroGPU only accepts a Space if a @spaces.GPU function is wired to a Gradio
# event. The UI below is never shown to users: our proxy routes are grafted in
# FRONT of Gradio's own routes, so `/` is the real panel.

def gpu_noop() -> str:
    return "ok"


gpu_noop = spaces.GPU(gpu_noop)

with gr.Blocks(title="پل پنل وب تلگرام") as demo:
    gr.Markdown("# 🌐 پل پنل وب تلگرام\nپنل در مسیر `/` سرو می‌شود.")
    _ping = gr.Button("ping", visible=False)
    _ping.click(gpu_noop, None, None, api_name=False)


def _graft_into(gradio_app) -> None:
    """Put our routes before Gradio's so `/api/*`, `/healthz` and the panel win."""
    gradio_app.router.routes[0:0] = list(app.router.routes)


if __name__ == "__main__":
    port = int(os.environ.get("PORT") or os.environ.get("GRADIO_SERVER_PORT") or 7860)

    _log_bot_identity()

    # Hugging Face may already have launched `demo` by now; wait briefly for it.
    deadline = time.time() + 15
    while time.time() < deadline and not (getattr(demo, "is_running", False) and getattr(demo, "app", None)):
        time.sleep(0.25)

    if not (getattr(demo, "is_running", False) and getattr(demo, "app", None)):
        demo.launch(
            server_name="0.0.0.0",
            server_port=port,
            ssr_mode=False,
            prevent_thread_lock=True,
        )

    _graft_into(demo.app)
    print(f"[web-bridge] grafted into Gradio app on port {port}; origin={ORIGIN} signer_id={SIGNER_ID}", flush=True)
    demo.block_thread()
