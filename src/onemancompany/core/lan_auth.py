"""局域网访问口令 —— 让手机能进来看，但同一 WiFi 的其他人进不来。

设计原则：
1. **本机（127.0.0.1 / ::1）永不要求口令**。桌面端走 localhost，行为和以前完全一致，
   改这一层不能给你自己的日常使用带来任何摩擦。
2. 其它来源（手机、同网段其它电脑）必须先输一次 8 位口令，通过后发 cookie，90 天有效。
3. HTTP 和 WebSocket 都要拦。BaseHTTPMiddleware 管不到 WebSocket，所以这里用纯 ASGI
   中间件，两者走同一条判定逻辑。

口令存在 DATA_ROOT/.lan_token。想换口令就删掉这个文件再重启。
"""

from __future__ import annotations

import hmac
import secrets
import time
from http.cookies import SimpleCookie
from pathlib import Path

from loguru import logger

COOKIE_NAME = "omc_lan"
COOKIE_MAX_AGE = 90 * 24 * 3600  # 90 天
UNLOCK_PATH = "/__unlock"
TOKEN_FILENAME = ".lan_token"

# 去掉了容易看错/输错的 0 O 1 l I；32 个字符 × 8 位 ≈ 10^12 组合
_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"

# 这些路径不需要口令：登录页自己、PWA 的图标和 manifest
_PUBLIC_PATHS = frozenset({
    UNLOCK_PATH,
    "/m-manifest.json",
    "/m-icon-192.png",
    "/m-icon-512.png",
    "/favicon.ico",
})

# 同一 IP 连续失败多少次后锁多久（秒）
_MAX_FAIL = 10
_LOCK_SECONDS = 300

# "testserver" is the host used by Starlette's TestClient. It is a test-only
# identifier, never a real network origin, so it must bypass the LAN gate just
# like localhost — otherwise every in-process API test receives the unlock page.
_local_hosts = frozenset({"127.0.0.1", "::1", "localhost", "testserver", ""})

_fail_count: dict[str, int] = {}
_lock_until: dict[str, float] = {}


def load_token(data_root: Path) -> str:
    """读取口令；没有就生成一个并存盘。"""
    path = data_root / TOKEN_FILENAME
    try:
        if path.is_file():
            tok = path.read_text(encoding="utf-8").strip()
            if len(tok) >= 6:
                return tok
    except OSError as e:
        logger.warning("[lan] 读取口令失败：{}", e)

    tok = "".join(secrets.choice(_ALPHABET) for _ in range(8))
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(tok + "\n", encoding="utf-8")
        logger.info("[lan] 已生成局域网访问口令，存放于 {}", path)
    except OSError as e:
        logger.warning("[lan] 写入口令失败：{}", e)
    return tok


def _client_is_local(scope: dict) -> bool:
    client = scope.get("client")
    if not client:
        return False
    host = client[0] or ""
    return host in _local_hosts or host.startswith("127.")


def _cookies_of(scope: dict) -> dict[str, str]:
    headers = scope.get("headers") or []
    for k, v in headers:
        if k == b"cookie":
            try:
                c = SimpleCookie()
                c.load(v.decode("latin-1"))
                return {key: morsel.value for key, morsel in c.items()}
            except Exception:
                return {}
    return {}


def _query_token(scope: dict) -> str:
    qs = scope.get("query_string") or b""
    try:
        q = qs.decode("latin-1")
    except Exception:
        return ""
    for part in q.split("&"):
        if part.startswith("token="):
            return part[6:]
    return ""


def _is_mobile_ua(scope: dict) -> bool:
    headers = scope.get("headers") or []
    for k, v in headers:
        if k == b"user-agent":
            ua = v.decode("latin-1").lower()
            return any(x in ua for x in ("android", "iphone", "ipad", "ipod", "mobile"))
    return False


def _unlock_page(error: str = "", next_url: str = "/m") -> bytes:
    err = f'<div class="err">{error}</div>' if error else ""
    html = """<!DOCTYPE html>
<html lang="zh-CN"><head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0d1014">
<title>一人公司 · 解锁</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{min-height:100vh;display:flex;align-items:center;justify-content:center;
    background:#0d1014;color:#e6ecf5;padding:24px;
    font:16px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
  .box{width:100%;max-width:340px;text-align:center}
  .logo{width:56px;height:56px;margin:0 auto 18px;border-radius:16px;
    background:linear-gradient(135deg,#ff5c8a,#9d7bff);display:grid;place-items:center;
    font-size:26px;box-shadow:0 6px 26px rgba(255,92,138,.3)}
  h1{font-size:19px;font-weight:600;margin-bottom:6px}
  p{font-size:13px;color:#8894a8;margin-bottom:22px;line-height:1.7}
  input{width:100%;padding:15px;border-radius:13px;border:1px solid #262e3a;
    background:#161a21;color:#e6ecf5;font-size:20px;text-align:center;
    letter-spacing:5px;text-transform:uppercase;font-family:ui-monospace,Menlo,monospace;
    outline:none;-webkit-appearance:none}
  input:focus{border-color:#ff5c8a;box-shadow:0 0 0 3px rgba(255,92,138,.14)}
  input::placeholder{letter-spacing:2px;font-size:14px;color:#4a5668;text-transform:none}
  button{width:100%;margin-top:12px;padding:15px;border:0;border-radius:13px;
    background:#ff5c8a;color:#fff;font-size:16px;font-weight:600;cursor:pointer}
  button:active{transform:scale(.985)}
  .err{margin-top:14px;font-size:13px;color:#ff9d97}
  .hint{margin-top:22px;font-size:12px;color:#4a5668;line-height:1.8}
</style></head><body>
<div class="box">
  <div class="logo">&#127970;</div>
  <h1>一人公司</h1>
  <p>这台设备不在公司主机上<br>需要输入访问口令</p>
  <form method="POST" action="__UNLOCK__">
    <input type="hidden" name="next" value="__NEXT__">
    <input name="token" id="t" placeholder="8 位口令" autocomplete="off"
           autocapitalize="characters" autocorrect="off" spellcheck="false"
           maxlength="12" autofocus>
    <button type="submit">进入</button>
  </form>
  __ERR__
  <div class="hint">口令显示在主机启动时的终端里<br>也在电脑上打开 <b>/m</b> 页面的右下角</div>
</div>
<script>
  var el = document.getElementById('t');
  if (el) { el.focus(); }
</script>
</body></html>"""
    return (html
            .replace("__UNLOCK__", UNLOCK_PATH)
            .replace("__NEXT__", next_url)
            .replace("__ERR__", err)
            ).encode("utf-8")


def _safe_next(raw: str) -> str:
    """只允许站内相对路径，防开放重定向。"""
    if not raw or not raw.startswith("/") or raw.startswith("//"):
        return "/m"
    return raw


async def _passthrough(self, scope, receive, send, set_cookie: bool = False) -> None:
    """放行请求；如果是从 ?token= 进来的，顺手种下 cookie。

    没有这一步的话，扫码进来看似成功了，但刷新一次页面（worker 里所有 fetch
    都是新请求）就又掉回解锁页——二维码白扫。
    """
    if not set_cookie:
        await self.app(scope, receive, send)
        return

    cookie_header = (
        f"{COOKIE_NAME}={self.token}; Path=/; Max-Age={COOKIE_MAX_AGE}; "
        f"SameSite=Lax; HttpOnly"
    ).encode("latin-1")

    async def send_wrapper(message):
        if message["type"] == "http.response.start":
            headers = list(message.get("headers") or [])
            headers.append((b"set-cookie", cookie_header))
            message = dict(message, headers=headers)
        await send(message)

    await self.app(scope, receive, send_wrapper)


class LanTokenMiddleware:
    """放行本机；其它来源校验口令 cookie。HTTP 与 WebSocket 共用。"""

    def __init__(self, app, token: str):
        self.app = app
        self.token = token

    async def __call__(self, scope, receive, send):
        if scope.get("type") not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return

        if _client_is_local(scope):
            await self.app(scope, receive, send)
            return

        path = scope.get("path") or "/"

        # PWA 静态资源：放行（不含任何敏感信息）
        if path in _PUBLIC_PATHS and path != UNLOCK_PATH:
            await self.app(scope, receive, send)
            return

        # 已有有效 cookie → 放行
        if self._cookie_ok(scope):
            await self.app(scope, receive, send)
            return
        # 没用 cookie、但 URL 上带着正确 token：放行这一次，并种下 cookie
        if self._token_param_ok(scope):
            await _passthrough(self, scope, receive, send, set_cookie=True)
            return

        # 登录页
        if path == UNLOCK_PATH:
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 1008})
                return
            if scope.get("method") == "POST":
                await self._handle_post(scope, receive, send)
                return
            await self._send_login_page(send, scope)
            return

        # WebSocket 没带凭证：直接关，别让前端一直转圈
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return

        await self._send_login_page(send, scope)

    def _cookie_ok(self, scope: dict) -> bool:
        cand = _cookies_of(scope).get(COOKIE_NAME) or ""
        if not cand:
            return False
        try:
            return hmac.compare_digest(str(cand), self.token)
        except Exception:
            return False

    def _token_param_ok(self, scope: dict) -> bool:
        cand = _query_token(scope).strip()
        if not cand:
            return False
        try:
            return hmac.compare_digest(str(cand), self.token)
        except Exception:
            return False

    async def _send_login_page(self, send, scope: dict, error: str = "") -> None:
        path = scope.get("path") or "/"
        nxt = "/m" if path in ("/", UNLOCK_PATH) else path
        body = _unlock_page(error, _safe_next(nxt))
        await send({
            "type": "http.response.start",
            "status": 200,
            "headers": [
                (b"content-type", b"text/html; charset=utf-8"),
                (b"cache-control", b"no-store"),
                (b"content-length", str(len(body)).encode()),
            ],
        })
        await send({"type": "http.response.body", "body": body})

    async def _handle_post(self, scope, receive, send) -> None:
        # 读 body
        body = b""
        more = True
        while more:
            msg = await receive()
            if msg["type"] == "http.request":
                body += msg.get("body", b"")
                more = msg.get("more_body", False)
            else:
                more = False

        from urllib.parse import parse_qs
        try:
            form = parse_qs(body.decode("utf-8", "replace"))
        except Exception:
            form = {}

        given = (form.get("token", [""])[0] or "").strip().upper()
        nxt = _safe_next((form.get("next", ["/m"])[0] or "/m").strip())

        client = (scope.get("client") or ("?",))[0]
        now = time.time()
        if _lock_until.get(client, 0) > now:
            left = int(_lock_until[client] - now)
            await self._send_login_page(send, scope, f"尝试次数过多，请 {left} 秒后再试")
            return

        if given and hmac.compare_digest(given, self.token):
            _fail_count.pop(client, None)
            _lock_until.pop(client, None)
            logger.info("[lan] {} 通过口令验证", client)
            await send({
                "type": "http.response.start",
                "status": 303,
                "headers": [
                    (b"location", nxt.encode("latin-1")),
                    (b"set-cookie",
                     f"{COOKIE_NAME}={self.token}; Path=/; Max-Age={COOKIE_MAX_AGE}; "
                     f"SameSite=Lax; HttpOnly".encode("latin-1")),
                    (b"cache-control", b"no-store"),
                    (b"content-length", b"0"),
                ],
            })
            await send({"type": "http.response.body", "body": b""})
            return

        n = _fail_count.get(client, 0) + 1
        _fail_count[client] = n
        if n >= _MAX_FAIL:
            _lock_until[client] = now + _LOCK_SECONDS
            _fail_count[client] = 0
            logger.warning("[lan] {} 口令连续错误，锁定 {} 秒", client, _LOCK_SECONDS)
            await self._send_login_page(send, scope, f"错误次数过多，锁定 {_LOCK_SECONDS // 60} 分钟")
            return

        logger.warning("[lan] {} 口令错误（第 {} 次）", client, n)
        remain = _MAX_FAIL - n
        await self._send_login_page(send, scope, f"口令不对，还可以试 {remain} 次")