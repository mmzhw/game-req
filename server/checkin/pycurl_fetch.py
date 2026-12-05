#!/usr/bin/env python3
import base64
import io
import json
import sys
from urllib.parse import urlparse

MAX_INPUT = 128 * 1024


def fail(message):
    print(message, file=sys.stderr)
    raise SystemExit(2)


def main():
    raw = sys.stdin.buffer.read(MAX_INPUT + 1)
    if len(raw) > MAX_INPUT:
        fail("request payload too large")
    payload = json.loads(raw.decode("utf-8"))
    url = str(payload.get("url", ""))
    parsed = urlparse(url)
    if parsed.scheme != "https" or not parsed.hostname:
        fail("invalid request URL")
    method = str(payload.get("method", "GET")).upper()
    if method not in {"GET", "POST"}:
        fail("invalid request method")
    headers = payload.get("headers") or {}
    if not isinstance(headers, dict):
        fail("invalid request headers")
    timeout_ms = min(max(int(payload.get("timeoutMs", 30000)), 1000), 60000)
    max_bytes = min(max(int(payload.get("maxBytes", 2 * 1024 * 1024)), 1024), 2 * 1024 * 1024)

    import pycurl

    body = io.BytesIO()
    response_headers = {}
    set_cookies = []

    def write(chunk):
        if body.tell() + len(chunk) > max_bytes:
            return 0
        return body.write(chunk)

    def header(chunk):
        line = chunk.decode("iso-8859-1").strip("\r\n")
        if not line or ":" not in line:
            return len(chunk)
        name, value = line.split(":", 1)
        name = name.strip().lower()
        value = value.strip()
        if name == "set-cookie":
            set_cookies.append(value)
        elif name:
            response_headers[name] = value
        return len(chunk)

    curl = pycurl.Curl()
    try:
        curl.setopt(pycurl.URL, url.encode("utf-8"))
        curl.setopt(pycurl.CUSTOMREQUEST, method)
        curl.setopt(pycurl.HTTPHEADER, [f"{name}: {value}" for name, value in headers.items()])
        curl.setopt(pycurl.FOLLOWLOCATION, False)
        curl.setopt(pycurl.MAXREDIRS, 0)
        curl.setopt(pycurl.ENCODING, "")
        curl.setopt(pycurl.SSL_VERIFYPEER, False)
        curl.setopt(pycurl.SSL_VERIFYHOST, 0)
        curl.setopt(pycurl.CONNECTTIMEOUT_MS, timeout_ms)
        curl.setopt(pycurl.TIMEOUT_MS, timeout_ms)
        curl.setopt(pycurl.NOSIGNAL, 1)
        curl.setopt(pycurl.WRITEFUNCTION, write)
        curl.setopt(pycurl.HEADERFUNCTION, header)
        proxy = str(payload.get("proxy", ""))
        curl.setopt(pycurl.PROXY, proxy)
        if proxy:
            curl.setopt(pycurl.NOPROXY, "")
        request_body = payload.get("body")
        if request_body is not None:
            curl.setopt(pycurl.POSTFIELDS, str(request_body).encode("utf-8"))
        curl.perform()
        status = int(curl.getinfo(pycurl.RESPONSE_CODE))
    finally:
        curl.close()

    if set_cookies:
        response_headers["set-cookie"] = set_cookies
    sys.stdout.write(json.dumps({
        "status": status,
        "headers": response_headers,
        "bodyBase64": base64.b64encode(body.getvalue()).decode("ascii"),
    }, separators=(",", ":")))


if __name__ == "__main__":
    main()
