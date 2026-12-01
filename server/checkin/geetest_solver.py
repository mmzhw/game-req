import json
import sys

from pypasser.captcha import geetest


def failure_code(error):
    name = type(error).__name__
    if isinstance(error, (ImportError, ModuleNotFoundError)):
        return "DEPENDENCY"
    if "RateLimit" in name:
        return "RATE_LIMIT"
    if name in {"RequestFailed", "ConnectError", "TimeoutException"}:
        return "NETWORK"
    if name in {"GeeTestSolveFailed", "RuntimeError"}:
        return "UNSOLVED"
    return "SOLVER_ERROR"


def main():
    request = json.load(sys.stdin)
    try:
        options = {
            "captcha_id": request["captchaId"],
            "risk_type": "auto",
            "proxy": request.get("proxy") or None,
            "attempts": 4,
            "timeout": 35,
        }
        if request.get("userAgent"):
            options["user_agent"] = request["userAgent"]
        result = geetest.v4.solve(**options)
        if not result.is_solved or not result.response_token:
            raise RuntimeError("GeeTest verification was not solved")
        payload = json.loads(result.response_token)
        required = {
            "captcha_id",
            "lot_number",
            "pass_token",
            "gen_time",
            "captcha_output",
        }
        if set(payload) < required:
            raise RuntimeError("GeeTest returned an incomplete verification result")
        json.dump({key: payload[key] for key in required}, sys.stdout)
    except Exception as error:
        json.dump({"code": failure_code(error), "kind": type(error).__name__}, sys.stderr)
        sys.stderr.write("\n")
        raise SystemExit(2) from None


if __name__ == "__main__":
    main()
