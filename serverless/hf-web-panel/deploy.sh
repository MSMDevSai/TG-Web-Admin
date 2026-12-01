#!/usr/bin/env bash
# ساخت/به‌روزرسانی Space روی Hugging Face (SDK: Gradio — بدون Docker)
#
#   HF_TOKEN=hf_... ./deploy.sh <hf-username>/<space-name>
#   ./deploy.sh HF_TOKEN=hf_... <hf-username>/<space-name>   # این شکل هم قبول است
#
# اگر HF_TOKEN ندهی، اسکریپت از لاگین قبلی (hf auth login) استفاده می‌کند.
# فقط به huggingface_hub نیاز دارد؛ اگر uv نصب باشد خودش محیط موقت می‌سازد.
set -euo pipefail

# اجازه بده توکن به‌صورت آرگومان اول هم داده شود (اشتباه رایج).
if [[ "${1:-}" == HF_TOKEN=* ]]; then
  export HF_TOKEN="${1#HF_TOKEN=}"
  shift
fi

SPACE="${1:-}"
if [ -z "$SPACE" ]; then
  echo "usage: HF_TOKEN=hf_... ./deploy.sh <hf-username>/<space-name>" >&2
  exit 1
fi

HERE="$(cd "$(dirname "$0")" && pwd)"

# پروکسی SOCKS برخی محیط‌ها را httpx نمی‌فهمد؛ HTTP(S)_PROXY سر جایش می‌ماند.
unset ALL_PROXY all_proxy 2>/dev/null || true

run_py() {
  if command -v uv >/dev/null 2>&1; then
    uv run --with "huggingface_hub>=0.23" python3 "$@"
  elif python3 -m pip --version >/dev/null 2>&1; then
    python3 -m pip install -q -U "huggingface_hub>=0.23"
    python3 "$@"
  else
    echo "نه uv پیدا شد و نه pip. یکی از این دو را نصب کن: uv یا python3-pip" >&2
    exit 1
  fi
}

run_py - "$SPACE" "$HERE" <<'PY'
import os
import sys

from huggingface_hub import HfApi

space = sys.argv[1].strip().strip("/")
folder = sys.argv[2]
token = (os.environ.get("HF_TOKEN") or "").strip() or None

api = HfApi(token=token)
try:
    who = api.whoami()
except Exception as exc:  # noqa: BLE001
    sys.exit(
        "ورود به هاگینگ‌فیس انجام نشد. HF_TOKEN را ست کن یا یک‌بار `hf auth login` بزن.\n"
        f"جزئیات: {exc}"
    )

print(f"→ حساب: {who.get('name') or who.get('fullname') or '?'}")
print(f"→ ساخت/بررسی Space: {space}")
api.create_repo(repo_id=space, repo_type="space", space_sdk="gradio", exist_ok=True, private=True)

print("→ آپلود فایل‌ها…")
api.upload_folder(
    repo_id=space,
    repo_type="space",
    folder_path=folder,
    ignore_patterns=[".env", ".env.*", "__pycache__/*", "*.pyc", ".git/*"],
    commit_message="deploy: Telegram serverless web bridge",
)

print()
print(f"✅ آپلود شد: https://huggingface.co/spaces/{space}")
print("   Secrets لازم: BOT_TOKEN")
print("   Variables لازم: SERVERLESS_ORIGIN=https://app8813333912.tgcloud.ai")
print("                    PROXY_TELEGRAM_ID=<آیدی عددی یک عضو پنل>")
PY
