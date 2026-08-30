"""~100 large employers to open first when batching internship tabs.

Curated for recognizable big tech, finance, consulting, pharma, retail, and industrial
names — not every S&P 500 member. ByteDance / TikTok are explicitly excluded.
"""
import re

PRIORITY_COMPANIES = [
    # Big tech & software
    "Google", "Meta", "Microsoft", "Apple", "Amazon", "NVIDIA", "Oracle", "Salesforce",
    "Adobe", "Intel", "AMD", "Cisco", "IBM", "Qualcomm", "Broadcom", "Micron",
    "Texas Instruments", "Spotify", "Netflix", "Uber", "Lyft", "Airbnb", "DoorDash",
    "Stripe", "Block", "PayPal", "Visa", "Mastercard", "American Express", "Shopify",
    "eBay", "Snap", "Pinterest", "LinkedIn", "Zoom", "Dropbox", "Atlassian", "ServiceNow",
    "Workday", "Snowflake", "Databricks", "Palantir", "MongoDB", "Datadog", "Cloudflare",
    "Twilio", "Okta", "CrowdStrike", "Palo Alto Networks", "Intuit", "Autodesk",
    # Finance & trading
    "JPMorgan", "Goldman Sachs", "Morgan Stanley", "Citigroup", "Bank of America",
    "Wells Fargo", "Capital One", "BlackRock", "Charles Schwab", "Citadel", "Jane Street",
    "Two Sigma", "Hudson River Trading", "Optiver", "IMC", "Jump Trading", "DRW",
    "Akuna Capital", "Susquehanna",
    # Consulting
    "McKinsey", "BCG", "Bain", "Deloitte", "Accenture", "PwC", "EY",
    # Healthcare / pharma
    "Johnson & Johnson", "Pfizer", "Merck", "AbbVie", "Eli Lilly", "UnitedHealth",
    # Retail & consumer
    "Walmart", "Target", "Costco", "Nike", "Procter & Gamble", "Coca-Cola",
    # Industrial / auto / aerospace
    "Tesla", "General Motors", "Ford", "Boeing", "Lockheed Martin", "Northrop Grumman",
    "RTX", "General Electric", "Honeywell",
    # Energy & telecom / media
    "Chevron", "ExxonMobil", "Comcast", "Disney", "Verizon", "AT&T",
]

# Never prioritize these — user request.
_EXCLUDE = {
    "bytedance", "tiktok", "douyin", "bytedance ltd", "tiktok inc",
}

_ALIASES = {
    "meta platforms": "Meta",
    "facebook": "Meta",
    "instagram": "Meta",
    "whatsapp": "Meta",
    "alphabet": "Google",
    "youtube": "Google",
    "google cloud": "Google",
    "amazon web services": "Amazon",
    "aws": "Amazon",
    "jp morgan": "JPMorgan",
    "jpmorgan chase": "JPMorgan",
    "j p morgan": "JPMorgan",
    "chase": "JPMorgan",
    "goldman": "Goldman Sachs",
    "goldman sachs group": "Goldman Sachs",
    "citi": "Citigroup",
    "citibank": "Citigroup",
    "bofa": "Bank of America",
    "amex": "American Express",
    "square": "Block",
    "snapchat": "Snap",
    "snap inc": "Snap",
    "linkedin corporation": "LinkedIn",
    "hewlett packard": "HP",
    "hp inc": "HP",
    "international business machines": "IBM",
    "raytheon": "RTX",
    "raytheon technologies": "RTX",
    "lockheed": "Lockheed Martin",
    "northrop": "Northrop Grumman",
    "hrt": "Hudson River Trading",
    "sig": "Susquehanna",
    "susquehanna international": "Susquehanna",
    "akuna": "Akuna Capital",
    "capitalone": "Capital One",
    "boston consulting group": "BCG",
    "bain & company": "Bain",
    "pricewaterhousecoopers": "PwC",
    "ernst & young": "EY",
    "ernst and young": "EY",
    "johnson and johnson": "Johnson & Johnson",
    "j&j": "Johnson & Johnson",
    "procter and gamble": "Procter & Gamble",
    "p&g": "Procter & Gamble",
    "general motors": "General Motors",
    "gm": "General Motors",
    "exxon": "ExxonMobil",
    "exxon mobil": "ExxonMobil",
    "palantir technologies": "Palantir",
    "mckinsey & company": "McKinsey",
}

_GENERIC = re.compile(
    r"\b(inc|incorporated|corp|corporation|co|company|group|holdings|holding|"
    r"plc|ltd|llc|the|technologies|technology|labs|systems|solutions)\b\.?",
    re.I,
)

_canon_by_norm: dict[str, str] | None = None


def _norm(name: str) -> str:
    n = _GENERIC.sub(" ", (name or "").lower())
    n = re.sub(r"[^a-z0-9]+", " ", n)
    return re.sub(r"\s+", " ", n).strip()


def _index() -> dict[str, str]:
    global _canon_by_norm
    if _canon_by_norm is None:
        _canon_by_norm = {_norm(c): c for c in PRIORITY_COMPANIES}
        for alias, canon in _ALIASES.items():
            _canon_by_norm[_norm(alias)] = canon
    return _canon_by_norm


def is_excluded(company_name: str) -> bool:
    key = _norm(company_name)
    if not key:
        return False
    if key in _EXCLUDE:
        return True
    for ex in _EXCLUDE:
        if ex in key or key in ex:
            return True
    return False


def match(company_name: str) -> str | None:
    """Canonical priority-company name, or None (including excluded names)."""
    if is_excluded(company_name):
        return None
    idx = _index()
    key = _norm(company_name)
    if not key:
        return None
    if key in idx:
        return idx[key]
    key_tokens = key.split()
    key_set = set(key_tokens)
    for norm_name, canon in idx.items():
        name_tokens = norm_name.split()
        if not name_tokens:
            continue
        if len(name_tokens) >= 2 and set(name_tokens) <= key_set:
            return canon
        if len(name_tokens) == 1 and name_tokens[0] in key_set and len(name_tokens[0]) >= 4:
            return canon
    return None


def sort_key(company_name: str) -> tuple[int, str]:
    """(0, canon) for priority companies first; (1, '') otherwise."""
    m = match(company_name)
    return (0, m) if m else (1, "")
