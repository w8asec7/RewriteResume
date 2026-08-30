"""Workday skills taxonomy — ESCO Skills Cloud proxy + learned host mappings.

Workday's own Skills Cloud list (~60k skills) is not publicly downloadable. ESCO is the
closest open taxonomy (Workday draws from public datasets like this). We use ESCO's free API
for prefix search and canonical labels, cache results locally, and remember labels that
actually worked on each Workday tenant.
"""
from __future__ import annotations

import json
import re
import urllib.parse
import urllib.request
from pathlib import Path

from . import config

ESCO_SEARCH = "https://ec.europa.eu/esco/api/search"
LEARNED_PATH = config.DATA_DIR / "workday_skill_learned.json"
CACHE_PATH = config.DATA_DIR / "workday_esco_cache.json"
HINTS_PATH = Path(__file__).resolve().parent.parent / "data" / "workday_skill_hints.json"


def _load_json(path: Path, default):
    try:
        if path.exists():
            return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        pass
    return default


def _save_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _heuristic_parts(skill: str) -> list[str]:
    out: list[str] = []
    raw = (skill or "").strip()
    if not raw:
        return out
    paren = re.search(r"\(([^)]*)\)", raw)
    no_paren = re.sub(r"\s*\([^)]*\)\s*", "", raw).strip()
    for piece in (raw, no_paren):
        if piece and piece not in out:
            out.append(piece)
    if paren:
        inner = paren.group(1).strip()
        if inner and inner not in out:
            out.append(inner)
    for part in re.split(r"[/,]|\s+&\s+|\s+and\s+", no_paren):
        part = part.strip()
        if part and part not in out:
            out.append(part)
    return out


def _labels_from_esco_hit(hit: dict) -> list[str]:
    labels: list[str] = []
    pref = hit.get("preferredLabel") or {}
    if isinstance(pref, dict):
        for key in ("en-us", "en"):
            val = (pref.get(key) or "").strip()
            if val:
                labels.append(val)
    for key in ("title", "searchHit"):
        val = (hit.get(key) or "").strip()
        if val and len(val) < 120:
            labels.append(val)
    deduped: list[str] = []
    for label in labels:
        if label not in deduped:
            deduped.append(label)
        plain = re.sub(r"\s*\([^)]*\)\s*$", "", label).strip()
        if plain and plain not in deduped:
            deduped.append(plain)
    return deduped


def esco_search(text: str, *, limit: int = 8) -> list[dict]:
    """Prefix search against ESCO skills (cached on disk)."""
    key = (text or "").strip().lower()
    if not key:
        return []
    cache = _load_json(CACHE_PATH, {})
    if key in cache:
        return cache[key]

    params = urllib.parse.urlencode({
        "language": "en",
        "type": "skill",
        "text": text.strip(),
        "limit": max(1, min(limit, 25)),
    })
    url = f"{ESCO_SEARCH}?{params}"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "ResumeRewriter/1.0 (local)"})
        with urllib.request.urlopen(req, timeout=12) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except Exception:
        return []

    results = (payload.get("_embedded") or {}).get("results") or []
    cache[key] = results
    _save_json(CACHE_PATH, cache)
    return results


def learn_mapping(skill: str, workday_label: str, host: str | None = None) -> None:
    skill = (skill or "").strip()
    label = (workday_label or "").strip()
    if not skill or not label:
        return
    data = _load_json(LEARNED_PATH, {"global": {}, "by_host": {}})
    data.setdefault("global", {})
    data.setdefault("by_host", {})
    data["global"][skill] = label
    if host:
        data["by_host"].setdefault(host, {})
        data["by_host"][host][skill] = label
    _save_json(LEARNED_PATH, data)


def resolve_queries(skill: str, host: str | None = None) -> list[str]:
    """Ordered search strings to type into Workday's skills box for this résumé skill."""
    out: list[str] = []

    def add(term: str | None) -> None:
        term = (term or "").strip()
        if term and term not in out:
            out.append(term)

    learned = _load_json(LEARNED_PATH, {"global": {}, "by_host": {}})
    if host:
        add((learned.get("by_host") or {}).get(host, {}).get(skill))
    add((learned.get("global") or {}).get(skill))

    hints = _load_json(HINTS_PATH, {})
    hint_key = skill if skill in hints else skill.lower()
    if isinstance(hints.get(hint_key), list):
        for h in hints[hint_key]:
            add(h)
    elif isinstance(hints.get(hint_key), str):
        add(hints[hint_key])

    for part in _heuristic_parts(skill):
        add(part)

    for hit in esco_search(skill, limit=6):
        for label in _labels_from_esco_hit(hit):
            add(label)

    return out[:12]


def resolve_batch(skills: list[str], host: str | None = None) -> dict[str, list[str]]:
    return {s: resolve_queries(s, host) for s in skills if (s or "").strip()}


def search_prefix(prefix: str, *, limit: int = 20) -> list[str]:
    """Prefix search — ESCO API plus local hints and learned labels."""
    prefix_l = (prefix or "").strip().lower()
    if not prefix_l:
        return []
    labels: list[str] = []

    def add(label: str | None) -> None:
        label = (label or "").strip()
        if label and label not in labels and label.lower().startswith(prefix_l):
            labels.append(label)

    hints = _load_json(HINTS_PATH, {})
    for key, val in hints.items():
        if isinstance(val, list):
            for v in val:
                add(v)
        else:
            add(str(val))
        if key.lower().startswith(prefix_l):
            add(key)

    learned = _load_json(LEARNED_PATH, {"global": {}, "by_host": {}})
    for val in (learned.get("global") or {}).values():
        add(val)
    for host_map in (learned.get("by_host") or {}).values():
        for val in host_map.values():
            add(val)

    for hit in esco_search(prefix, limit=limit):
        for label in _labels_from_esco_hit(hit):
            add(label)

    return labels[:limit]
