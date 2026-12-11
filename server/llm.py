"""Yerel LLM (Ollama, Qwen3 4B) istemcisi. LLM yoksa/çökerse None döner; çağıran kural tabanlı yedeğe düşer."""
from __future__ import annotations

import json
import logging
import os
import re
import time

import httpx

log = logging.getLogger("llm")
OLLAMA = os.getenv("OLLAMA_URL", "http://127.0.0.1:11434")
MODEL = os.getenv("LLM_MODEL", "qwen3:4b")
DISABLED = os.getenv("LLM_OFF") == "1"

last_latency_s: float | None = None
last_error: str | None = None


def available() -> bool:
    if DISABLED:
        return False
    try:
        tags = httpx.get(f"{OLLAMA}/api/tags", timeout=2).json()
        return any(m["name"].startswith(MODEL.split(":")[0]) for m in tags.get("models", []))
    except Exception:
        return False


def _chat(system: str, user: str, fmt, timeout: float) -> str | None:
    global last_latency_s, last_error
    if DISABLED:
        return None
    body = {
        "model": MODEL,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "stream": False,
        "think": False,  # Qwen3 "düşünme" modunu kapat → hızlı
        "options": {"temperature": 0.2, "num_predict": 300},
        "keep_alive": "30m",
    }
    if fmt is not None:
        body["format"] = fmt
    t0 = time.time()
    try:
        r = httpx.post(f"{OLLAMA}/api/chat", json=body, timeout=timeout)
        r.raise_for_status()
        last_latency_s = round(time.time() - t0, 2)
        last_error = None
        text = r.json()["message"]["content"]
        return re.sub(r"<think>.*?</think>", "", text, flags=re.S).strip()
    except Exception as e:  # ağ, zaman aşımı, model yok…
        last_error = str(e)[:200]
        log.warning("LLM hatası: %s", e)
        return None


def chat_json(system: str, user: str, schema: dict | None = None, timeout: float = 40) -> dict | None:
    text = _chat(system, user, schema or "json", timeout)
    if text is None:
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", text, flags=re.S)
        try:
            return json.loads(m.group(0)) if m else None
        except json.JSONDecodeError:
            return None


def chat_text(system: str, user: str, timeout: float = 40) -> str | None:
    # Serbest metin modunda küçük model uzun uzun yazabiliyor; JSON şemasıyla tek alan iste.
    schema = {"type": "object", "properties": {"metin": {"type": "string"}}, "required": ["metin"]}
    out = chat_json(system + ' Yanıtı {"metin": "..."} biçiminde ver.', user, schema, timeout)
    if not out or not isinstance(out.get("metin"), str) or not out["metin"].strip():
        return None
    return out["metin"].strip()
