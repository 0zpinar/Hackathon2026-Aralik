"""Aracı LLM (LangGraph).

- Sürünün dili sabit bir biçimsel gramerdir (TSG, Rust'ta). LLM dili tasarlamaz; YKİ emirlerini
  bu gramerde CÜMLE olarak üretir, ayrıştırıcı + emniyet denetimi geçmeyen cümle telsize çıkmaz.
- Sürünün çözemediği düğümleri (tırmandırmalar) toplar; kendi çözebiliyorsa çözer,
  çözemiyorsa YKİ'ye TEK birleşik soru sorar (`interrupt`) ve cevabı plana çevirir.
- Türkçe durum raporu yazar, YKİ'nin doğal dil emrini komuta çevirir.

Kararın kendisi deterministik kurallarla verilir; LLM dili tasarlar, soruyu ve raporu
Türkçe yazar. LLM yoksa her adımın şablonlu yedeği vardır.
"""
from __future__ import annotations

import json
import re
from typing import Any, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt

try:
    from langgraph.checkpoint.memory import InMemorySaver as _Saver
except ImportError:  # eski sürüm
    from langgraph.checkpoint.memory import MemorySaver as _Saver

import llm

# ------------------------------------------------------------------ tırmandırma grafiği
class EscState(TypedDict, total=False):
    escalations: list[dict]   # [{det, cell, conf, owner}]
    swarm: dict               # {free: [ids], low: [ids]}
    decision: str             # "auto" | "ask"
    question: str
    options: list[dict]       # [{id, label}]
    answer: str
    actions: list[dict]       # dünyaya uygulanacak komutlar
    note: str                 # YKİ'ye gösterilen açıklama


NEAR_M = 350.0  # boştaki İHA bu kadar yakınsa aracı kendisi yönlendirir; uzaksa taramayı bölmek YKİ'nin kararıdır


def _nearest(e: dict, free: dict) -> tuple[int | None, float]:
    best, bd = None, float("inf")
    for k, (x, y) in free.items():
        d = ((x - e["x"]) ** 2 + (y - e["y"]) ** 2) ** 0.5
        if d < bd:
            best, bd = int(k), d
    return best, bd


def _triage(s: EscState) -> EscState:
    esc = sorted(s["escalations"], key=lambda e: -e["conf"])
    free = s["swarm"].get("free_pos", {})
    # Tek düğüm ve yakında boşta İHA var → aracı kendisi çözer, YKİ'yi meşgul etmez.
    if len(esc) == 1:
        k, d = _nearest(esc[0], free)
        if k is not None and d <= NEAR_M:
            e = esc[0]
            return {
                "decision": "auto",
                "actions": [{"type": "verify", "dets": [e["det"]]}],
                "note": f"Aracı: {e['cell']} için sürüde yardım bulunamamıştı; {d:.0f} m uzaktaki boş İHA-{k + 1}'i doğrulamaya yönlendirdim. YKİ'yi meşgul etmedim.",
            }
    dists = [(_nearest(e, free)[1]) for e in esc]
    cells = ", ".join(
        f"{e['cell']} (güven %{e['conf']}, en yakın boş İHA {d:.0f} m)" if d < float("inf") else f"{e['cell']} (güven %{e['conf']}, boş İHA yok)"
        for e, d in zip(esc, dists)
    )
    top = esc[0]
    options = [
        {"id": "all", "label": f"Hepsini doğrulayın ({len(esc)} hücre)" if len(esc) > 1 else f"{top['cell']} doğrulansın, taramayı bölün"},
        {"id": "top", "label": f"Yalnızca {top['cell']} (%{top['conf']}) doğrulansın, diğerleri yanlış alarm sayılsın"} if len(esc) > 1 else None,
        {"id": "skip", "label": "Taramaya devam, bunları şimdilik atlayın"},
    ]
    options = [o for o in options if o]
    fallback_q = (
        f"Sürü {len(esc)} belirsiz tespiti kendi arasında doğrulayamadı: {cells}. "
        "Taramayı bölüp doğrulamaya İHA gönderelim mi?"
    )
    q = llm.chat_text(
        "Sen bir İHA sürüsü ile AFAD YKİ operatörü arasındaki aracısın. Operatöre TEK, kısa (en fazla 2 cümle), soru işaretiyle biten "
        "net bir Türkçe soru yaz. Yalnızca verilen bilgileri kullan; seçenekleri listeleme. "
        "Örnek: 'L3'te %77 güvenli olası kazazedeyi sürü doğrulayamadı ve yakında boş İHA yok; taramayı bölüp bir İHA gönderelim mi?'",
        f"Sürünün kendi arasında çözemediği tespitler: {cells}. Bataryası düşük İHA'lar: {s['swarm'].get('low', [])}. "
        f"Operatörün seçenekleri: {[o['label'] for o in options]}",
        timeout=30,
    )
    # Küçük model bazen girdiyi aynen geri yazıyor: soru değilse ya da uzunsa şablona düş.
    if not q or "seçenek" in q.lower() or len(q) > 280 or "?" not in q:
        q = fallback_q
    return {"decision": "ask", "question": q.strip(), "options": options}


def _ask(s: EscState) -> EscState:
    answer = interrupt({"question": s["question"], "options": s["options"]})
    return {"answer": answer}


def _apply(s: EscState) -> EscState:
    if s.get("decision") == "auto":
        return {}
    esc = sorted(s["escalations"], key=lambda e: -e["conf"])
    ids = [e["det"] for e in esc]
    a = s.get("answer")
    if a == "all":
        return {"actions": [{"type": "verify", "dets": ids}], "note": "YKİ kararı: hepsi doğrulanacak, İHA'lar yönlendirildi."}
    if a == "top":
        return {
            "actions": [{"type": "verify", "dets": ids[:1]}, {"type": "dismiss", "dets": ids[1:]}],
            "note": f"YKİ kararı: yalnızca {esc[0]['cell']} doğrulanacak.",
        }
    return {"actions": [{"type": "dismiss", "dets": ids}], "note": "YKİ kararı: tarama önceliklendi, tespitler atlandı."}


def build_graph():
    g = StateGraph(EscState)
    g.add_node("triage", _triage)
    g.add_node("ask", _ask)
    g.add_node("apply", _apply)
    g.add_edge(START, "triage")
    g.add_conditional_edges("triage", lambda s: "ask" if s["decision"] == "ask" else "apply", ["ask", "apply"])
    g.add_edge("ask", "apply")
    g.add_edge("apply", END)
    return g.compile(checkpointer=_Saver())


GRAPH = build_graph()


def start_escalation(thread: str, escalations: list[dict], swarm: dict) -> dict[str, Any]:
    """Grafiği başlatır. Dönen: {"question":..., "options":...} (YKİ'ye soruldu) ya da {"actions":..., "note":...}."""
    cfg = {"configurable": {"thread_id": thread}}
    out = GRAPH.invoke({"escalations": escalations, "swarm": swarm}, cfg)
    if "__interrupt__" in out:
        return dict(out["__interrupt__"][0].value)
    return {"actions": out.get("actions", []), "note": out.get("note", "")}


def answer_escalation(thread: str, option: str) -> dict[str, Any]:
    cfg = {"configurable": {"thread_id": thread}}
    out = GRAPH.invoke(Command(resume=option), cfg)
    return {"actions": out.get("actions", []), "note": out.get("note", "")}


# ------------------------------------------------------------------ rapor ve doğal dil emri
def sitrep(metrics: dict, recent: list[str]) -> tuple[str, str]:
    """Sayılar her zaman şablondan gelir (LLM sayı uyduramaz); LLM yalnızca son olayları tek cümlede özetler."""
    facts = (
        f"T+{metrics['t'] / 60:.0f} dk · taranan %{metrics['coverage'] * 100:.0f} · "
        f"doğrulanan {metrics['confirmed_true'] + metrics['confirmed_false']} · bekleyen {metrics['pending']} · "
        f"YKİ'ye soru {metrics['questions']}."
    )
    if not recent:
        return facts, "şablon"
    summary = llm.chat_text(
        "Sen bir İHA sürüsünün AFAD YKİ'sine rapor veren aracısın. Aşağıdaki telsiz mesajlarını TEK kısa Türkçe cümlede özetle. "
        "YALNIZCA mesajlarda geçen bilgiyi kullan; hava, sayı, süre ya da mesajda olmayan hiçbir şey ekleme.",
        "Mesajlar:\n" + "\n".join(recent[-10:]),
        timeout=30,
    )
    return (f"{facts} {summary}" if summary else facts), ("llm" if summary else "şablon")




TSG_GUIDE = """Taktik Sürü Grameri (TSG). YKİ cümlesi biçimi:  Y>ALICI FİİL [@HÜCRE] [arg] [ [pri=0-3] ]
ALICI: * (herkes) ya da U1..U5 (İHA no). Hücreler A1..L12 (harf=sütun, sayı=satır).
YKİ fiilleri:
  SCAN @C3          → o hücre öncelikle taransın (alıcı * olabilir, en yakın İHA seçilir)
  GO @B5            → o İHA hücreye gidip doğrulasın (alıcı tek İHA olmalı: Y>U2 GO @B5)
  RTL               → o İHA üsse dönsün (Y>U3 RTL)
  REJECT @K7        → o tespit yanlış alarm sayılsın (Y>* REJECT @K7)
  RELAY alt=60      → röle ol, irtifa 20–120 m
Koşullu: Y>* IF snr<-5 THEN RELAY alt=60      (değişken: snr, bat, dist, conf; < veya >)
Öncelik eki: Y>* SCAN @E5 [pri=1]
Boşluk kuralları: 'bat>30' bitişik; '@' ile hücre bitişik.
Birden çok hücre varsa HER hücre için ayrı cümle yaz.
"Kanal kötüleşirse / karıştırma artarsa" → snr<0 kullan (snr dB, -40..40). bat ve conf yüzde (0..100), dist metre."""


CELL_RE = re.compile(r"\b([A-La-l])\s?(1[0-2]|[1-9])\b")


def _rule_sentences(text: str) -> list[str]:
    cells = [f"{a.upper()}{b}" for a, b in CELL_RE.findall(text)]
    m = re.search(r"(?:İHA|iha|IHA|U)[-\s]?([1-9])", text)
    if re.search(r"dön|don|üsse|geri", text, re.I) and m:
        return [f"Y>U{m.group(1)} RTL"]
    if re.search(r"yanlış alarm|iptal|boşver", text, re.I) and cells:
        return [f"Y>* REJECT @{c}" for c in cells]
    if m and cells and re.search(r"git|doğrula|bak", text, re.I):
        return [f"Y>U{m.group(1)} GO @{cells[0]}"]
    return [f"Y>* SCAN @{c} [pri=1]" for c in cells]


def command_to_sentences(text: str, validate) -> tuple[list[str], str, list[str]]:
    """YKİ'nin doğal dil emrini TSG cümlelerine çevirir.

    `validate(cümle)` geçersizse ValueError atar (gramer ya da emniyet). LLM'in cümleleri
    doğrulanır; hatalıysa hata mesajıyla bir kez daha denenir; yine olmazsa kural tabanlı yedek.
    Dönen: (geçerli cümleler, kaynak, reddedilen cümle+gerekçe listesi).
    """
    rejected: list[str] = []
    schema = {"type": "object", "properties": {"cumleler": {"type": "array", "items": {"type": "string"}}}, "required": ["cumleler"]}
    user = f"Emir: {text}"
    for _ in range(2):
        out = llm.chat_json(
            "Sen AFAD YKİ operatörünün emirlerini İHA sürüsünün biçimsel diline çeviren derleyicisin. "
            "Yalnızca aşağıdaki gramere uyan cümleler üret, en fazla 4 cümle. JSON: {\"cumleler\": [\"Y>...\"]}\n" + TSG_GUIDE,
            user,
            schema,
            timeout=30,
        )
        if not out or not isinstance(out.get("cumleler"), list):
            break
        good, errs = [], []
        for c in out["cumleler"][:4]:
            try:
                validate(str(c))
                good.append(str(c).strip())
            except ValueError as e:
                errs.append(f"{c} → {e}")
        rejected += errs
        if good and not errs:
            return good, "llm", rejected
        if good:
            return good, "llm (kısmen)", rejected
        user = f"Emir: {text}\nÖnceki cümlelerin reddedildi:\n" + "\n".join(errs) + "\nDüzelt."
    good = []
    for c in _rule_sentences(text):
        try:
            validate(c)
            good.append(c)
        except ValueError as e:
            rejected.append(f"{c} → {e}")
    return good, "kural", rejected
