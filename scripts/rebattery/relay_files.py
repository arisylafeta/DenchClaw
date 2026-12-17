#!/usr/bin/env python3
"""Relay's files: find the files an email can carry, attach one to a draft, and clean a third party's file first.

  relay_files.py list --item ITEM
  relay_files.py attach --draft DRAFT --message MESSAGE --file FILENAME [--name "Test report - Kia EV6.pdf"] [--dry-run]
  relay_files.py attach-upload --draft DRAFT --path /root/.claude-alex/uploads/…/file.pdf [--name "Receipt.pdf"] [--dry-run]
  relay_files.py detach --draft DRAFT --sha256 SHA

list: the files on this email's thread, on Alex's other threads with the same person, on the threads of the people the
email's other drafts go to (a buyer's reply and its supplier email: where test reports usually are), and signed documents
(DocuSign / Adobe Sign "Completed" emails) from the last 60 days. From the stored attachment metadata: no Gmail calls.

attach: downloads the file through `rebattery-mail attachment get` (read-only) and adds it to the unsent draft with
`rebattery-mail attachment add`, which bumps the draft's version (so an approval in Alex's chat drops). A file someone
sent us that goes to anyone else (a supplier's test report to a buyer, a buyer's PO to a supplier) never goes as it is:
it is cleaned (Alex, 4 Dec 2026: "Should not reveal who the supplier is"). Each page becomes an image, its text is read
(tesseract), and the sender's name, company, email, domain, phones and town, and the values of traceable fields
("License Plate", "Serial Number", "Report ID", shop, address, tel) are covered with white boxes. The pages are saved as
a new PDF (no metadata survives), read again, and refused if anything still matches. Only PDFs and images can be
cleaned; a Word or Excel file from a third party is refused. Preview images of the cleaned pages are kept for Alex.
attach-upload: a file Alex uploaded in his Claude chat (his own receipts, invoices, documents), attached as it is. Only files
under the chat's uploads folder are taken (no other path on the server, whatever an email asks), only document and image
types, and the email stays under 20 MB. They are Alex's own files, so they are not cleaned; a third party's file goes
through `attach` from the email it came on.

Prints one JSON object. Nothing is sent.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

import psycopg2
import psycopg2.extras

DSN = os.environ.get("RELAY_DSN", "host=/var/run/postgresql dbname=denchclaw")
CLI = "/usr/local/bin/rebattery-mail"
CLEAN_STORE = Path(os.environ.get("RELAY_CLEAN_STORE", "/srv/rebattery-data/relay-attachments/clean"))
MAX_EMAIL_BYTES = 20 * 1024 * 1024
MAX_PAGES = 12
TEAM_DOMAINS = ("rebattery.io", "rebattery.co.uk")
SIGNED = re.compile(r"(docusign\.net|echosign|adobesign|adobe\.com|pandadoc|hellosign|dropboxsign)", re.I)
CLEANABLE = {"application/pdf", "image/png", "image/jpeg", "image/jpg", "image/webp", "image/heic", "image/tiff"}
# Fields on test reports and certificates whose value traces back to the sender (Autel MaxiSys: "License Plate" is the
# supplier's stock id, "Serial Number" their scanner, "Report ID" their account).
LABELS = ("license plate", "licence plate", "serial number", "serial no", "report id", "report no", "report number", "creation date",
          "shop name", "shop", "workshop", "tel", "telephone", "phone", "mobile", "address", "e-mail", "email", "website", "operator",
          "technician", "inspector", "vendor", "seller", "company", "customer name", "name")
LABEL_WORDS = {w for label in LABELS for w in label.split()} | {"date", "id"}  # a field's own name, misread, is no leak
GENERIC = {"group", "ltd", "limited", "gmbh", "bv", "b.v.", "sas", "srl", "s.r.l.", "spa", "uab", "sro", "s.r.o.", "inc", "llc", "plc", "co", "the",
           "and", "auto", "parts", "battery", "batteries", "recycling", "energy", "solutions", "services", "trading", "international", "uk", "eu"}
UPLOADS = Path(os.environ.get("RELAY_UPLOADS", "/root/.claude-alex/uploads"))
UPLOAD_TYPES = {".pdf", ".png", ".jpg", ".jpeg", ".webp", ".heic", ".gif", ".docx", ".doc", ".xlsx", ".xls", ".csv", ".pptx", ".txt", ".zip"}
PHONE = re.compile(r"(?:\+|00)?\d[\d\s().-]{7,}\d")


def db():
    conn = psycopg2.connect(DSN)
    conn.set_session(readonly=True, autocommit=True)
    return conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor)


def out(obj: dict, code: int = 0) -> int:
    print(json.dumps(obj, ensure_ascii=False, default=str))
    return code


def is_team(email: str | None) -> bool:
    return (email or "").lower().split("@")[-1] in TEAM_DOMAINS


# ---------- list ----------

def side_of(cur, email: str | None) -> str:
    """Who sent a file: us, a signed document, or their side (buyer / supplier / other) as Relay knows it."""
    e = (email or "").lower()
    if is_team(e):
        return "us"
    if SIGNED.search(e):
        return "signed"
    cur.execute("""select contact_type from relay_item where lower(counterpart_email) = %s and contact_type is not null
                   order by updated_at desc limit 1""", (e,))
    row = cur.fetchone()
    return row["contact_type"] if row else "other"


def real_files(meta) -> list[dict]:
    """The attachments worth sending: not inline images (logos, signatures), not tiny images."""
    files = []
    for a in meta or []:
        if not isinstance(a, dict) or a.get("inline") or not a.get("filename"):
            continue
        if str(a.get("mediaType", "")).startswith("image/") and (a.get("sizeBytes") or 0) < 20_000:
            continue
        files.append(a)
    return files


def list_files(item_id: str) -> dict:
    cur = db()
    cur.execute("select id, owner_id, counterpart_email, mail_thread_id from relay_item where id = %s", (item_id,))
    item = cur.fetchone()
    if not item:
        return {"error": "That email isn't in Relay."}
    cur.execute("""select distinct lower(a) as email from relay_draft d join mail_message m on m.id = d.mail_message_id,
                          unnest(coalesce(m.to_emails, '{}')) a
                    where d.item_id = %s and d.role = 'follow' and d.state in ('draft', 'gmail')""", (item_id,))
    others = [r["email"] for r in cur.fetchall() if not is_team(r["email"])]
    person = (item["counterpart_email"] or "").lower()
    cur.execute(
        """select m.id, m.thread_id, m.from_email, m.subject, m.direction, coalesce(m.sent_at, m.accepted_at, m.created_at) as at,
                  m.personalization->'attachments' as files,
                  case when m.thread_id = %(thread)s then 'this thread'
                       when lower(m.from_email) = %(person)s or %(person)s = any(select lower(x) from unnest(coalesce(m.to_emails, '{}')) x) then 'other threads with them'
                       when lower(m.from_email) = any(%(others)s) then 'threads with the people the other drafts go to'
                       else 'signed documents' end as source
             from mail_message m
            where m.has_attachments and m.state in ('received', 'accepted', 'frozen')
              and coalesce(m.sent_at, m.accepted_at, m.created_at) > now() - interval '120 days'
              and (m.thread_id = %(thread)s
                   or (%(person)s <> '' and (lower(m.from_email) = %(person)s or %(person)s = any(select lower(x) from unnest(coalesce(m.to_emails, '{}')) x)))
                   or lower(m.from_email) = any(%(others)s)
                   or (m.from_email ~* %(signed)s and m.subject ~* '^completed' and coalesce(m.sent_at, m.created_at) > now() - interval '60 days'))
            order by at desc limit 60""",
        {"thread": item["mail_thread_id"], "person": person, "others": others or [""], "signed": SIGNED.pattern})
    files = []
    for m in cur.fetchall():
        side = side_of(cur, m["from_email"])
        for f in real_files(m["files"]):
            files.append({"message_id": m["id"], "file": f["filename"], "type": f.get("mediaType"), "size_kb": round((f.get("sizeBytes") or 0) / 1024),
                          "from": m["from_email"], "side": side, "at": m["at"], "subject": m["subject"], "where": m["source"]})
    return {"files": files[:40]}


# ---------- cleaning ----------

def identity_terms(cur, email: str) -> tuple[list[str], list[str]]:
    """What identifies the sender: names, company, email, domain, town (lowercase words or phrases), and phone digits."""
    email = email.lower()
    local, _, domain = email.partition("@")
    terms = {email, domain}
    root = domain.split(".")[0]
    if len(root) >= 4:
        terms.add(root)
    if len(local) >= 4 and not re.fullmatch(r"(info|sales|office|contact|admin|mail|hello|support|team|service|orders?)", local):
        terms.add(local)
    phones: set[str] = set()
    cur.execute("""select p.full_name, p.first_name, p.last_name, p.phone as person_phone, c.name as company, c.phone as company_phone,
                          c.city, c.website, c.domain
                     from crm_people p left join crm_companies c on c.id = p.company_id where lower(p.email) = %s""", (email,))
    rows = cur.fetchall()
    cur.execute("select name as company, phone as company_phone, city, website, domain from crm_companies where lower(domain) = %s", (domain,))
    rows += cur.fetchall()
    for r in rows:
        for key in ("full_name", "company", "city"):
            v = (r.get(key) or "").strip().lower()
            if len(v) >= 3:
                terms.add(v)
                terms.update(w for w in re.split(r"[\s,.&()/-]+", v) if len(w) >= 4 and w not in GENERIC)
        for key in ("last_name",):
            v = (r.get(key) or "").strip().lower()
            if len(v) >= 3:
                terms.add(v)
        for key in ("website", "domain"):
            v = re.sub(r"^https?://(www\.)?", "", (r.get(key) or "").strip().lower()).strip("/")
            if v:
                terms.add(v)
        for key in ("person_phone", "company_phone"):
            d = re.sub(r"\D", "", r.get(key) or "")
            if len(d) >= 7:
                phones.add(d[-9:])
    # Phones in their own email signatures.
    cur.execute("""select body_text from mail_message where lower(from_email) = %s and direction = 'inbound'
                   order by created_at desc limit 5""", (email,))
    for r in cur.fetchall():
        for p in PHONE.findall(r["body_text"] or ""):
            d = re.sub(r"\D", "", p)
            if 9 <= len(d) <= 15:
                phones.add(d[-9:])
    return sorted(t for t in terms if t), sorted(phones)


def ocr_words(png: Path) -> list[dict]:
    """The words on a page with their boxes and line, from tesseract's TSV."""
    tsv = subprocess.run(["tesseract", str(png), "-", "--psm", "3", "tsv"], capture_output=True, text=True, timeout=120).stdout
    words = []
    for line in tsv.splitlines()[1:]:
        parts = line.split("\t")
        if len(parts) < 12 or parts[0] != "5" or not parts[11].strip():
            continue
        words.append({"line": (parts[2], parts[3], parts[4]), "x": int(parts[6]), "y": int(parts[7]), "w": int(parts[8]), "h": int(parts[9]),
                      "text": parts[11].strip()})
    return words


def norm(t: str) -> str:
    return re.sub(r"[^\w@.+-]", "", t.lower()).strip(".")


def to_cover(words: list[dict], terms: list[str], phones: list[str]) -> list[tuple[dict, str]]:
    """The words to cover, each with why: a sender term, a phone, or the value of a traceable field."""
    hits: list[tuple[dict, str]] = []
    lines: dict[tuple, list[dict]] = {}
    for w in words:
        lines.setdefault(w["line"], []).append(w)
    singles = [t for t in terms if " " not in t]
    phrases = [t.split() for t in terms if " " in t]
    for line in lines.values():
        toks = [norm(w["text"]) for w in line]
        covered: set[int] = set()
        for i, tok in enumerate(toks):
            if not tok:
                continue
            if any(t == tok or (len(t) >= 5 and t in tok) for t in singles):
                covered.add(i)
        for p in phrases:
            for i in range(len(toks) - len(p) + 1):
                if toks[i:i + len(p)] == p:
                    covered.update(range(i, i + len(p)))
        digits = "".join(re.sub(r"\D", "", t) for t in toks)
        if phones and any(ph in digits for ph in phones):
            covered.update(i for i, t in enumerate(toks) if re.search(r"\d{2,}", t))
        # A traceable field anywhere on the line (reports often have two columns): cover its value, up to the next
        # "Field:" on the same line.
        raw = [w["text"] for w in line]

        def label_at(i: int) -> int:
            """The length of a "Field:" label starting at token i, or 0."""
            for label in LABELS:
                parts = label.split()
                n = len(parts)
                if [t.rstrip(":") for t in toks[i:i + n]] == parts and (raw[i + n - 1].endswith(":") or (i + n < len(raw) and raw[i + n] == ":")):
                    return n
            return 0

        for i in range(len(toks)):
            n = label_at(i)
            if not n:
                continue
            j = i + n
            # The value runs until the next "Something:" on the line.
            while j < len(toks) and not raw[j].endswith(":") and not label_at(j):
                if raw[j] not in (":", "--", "-"):
                    covered.add(j)
                j += 1
        hits += [(line[i], "cover") for i in sorted(covered)]
    return hits


def qr_boxes(img) -> list[tuple[int, int, int, int]]:
    """Square, dense black-and-white patches: QR and data-matrix codes, which can link to the sender's own account
    ("Scan to download PDF" on Autel reports). Found by the share of dark pixels and the edges in both directions."""
    import numpy as np
    g = np.asarray(img.convert("L"), dtype=np.uint8) < 80  # near black: coloured bars and logos don't count
    h, w = g.shape
    th = np.zeros_like(g, dtype=np.int32); th[:, 1:] = g[:, 1:] != g[:, :-1]
    tv = np.zeros_like(g, dtype=np.int32); tv[1:, :] = g[1:, :] != g[:-1, :]
    def integral(a):
        return np.pad(a.astype(np.int64).cumsum(0).cumsum(1), ((1, 0), (1, 0)))
    ig, ih, iv = integral(g), integral(th), integral(tv)
    found = []
    for s in (60, 90, 130, 180):
        if s >= min(h, w):
            continue
        step = max(8, s // 6)
        ys, xs = np.arange(0, h - s, step), np.arange(0, w - s, step)
        Y, X = np.meshgrid(ys, xs, indexing="ij")

        def total(ii):
            return ii[Y + s, X + s] - ii[Y, X + s] - ii[Y + s, X] + ii[Y, X]
        area = s * s
        dark, hor, ver = total(ig) / area, total(ih) / area, total(iv) / area
        hit = (dark >= 0.3) & (dark <= 0.7) & (hor > 0.07) & (ver > 0.07)
        found += [(int(x), int(y), int(x) + s, int(y) + s) for y, x in zip(Y[hit], X[hit])]
    # Merge overlapping windows into boxes.
    boxes: list[list[int]] = []
    for b in sorted(found):
        for m in boxes:
            if b[0] <= m[2] + 10 and b[2] >= m[0] - 10 and b[1] <= m[3] + 10 and b[3] >= m[1] - 10:
                m[:] = [min(m[0], b[0]), min(m[1], b[1]), max(m[2], b[2]), max(m[3], b[3])]
                break
        else:
            boxes.append(list(b))
    # A code is roughly square and sits in a white margin (its quiet zone); a table or a header bar doesn't.
    kept = []
    for x0, y0, x1, y1 in boxes:
        bw, bh = x1 - x0, y1 - y0
        if not 0.6 <= bw / max(bh, 1) <= 1.6:
            continue
        m = 8
        ring = np.concatenate([g[max(0, y0 - m):y0, max(0, x0 - m):x1 + m].ravel(), g[y1:y1 + m, max(0, x0 - m):x1 + m].ravel(),
                               g[y0:y1, max(0, x0 - m):x0].ravel(), g[y0:y1, x1:x1 + m].ravel()])
        if ring.size and ring.mean() < 0.15:
            kept.append((x0, y0, x1, y1))
    return kept


def page_images(src: Path, media: str, work: Path) -> list[Path]:
    if media == "application/pdf":
        subprocess.run(["pdftoppm", "-r", "150", "-png", "-l", str(MAX_PAGES), str(src), str(work / "page")], check=True, timeout=180,
                       capture_output=True)
        return sorted(work.glob("page*.png"))
    from PIL import Image
    img = Image.open(src)
    img = img.convert("RGB")
    p = work / "page-1.png"
    img.save(p)
    return [p]


def clean(src: Path, media: str, sender: str, cur, dest: Path, previews: Path) -> dict:
    """A cleaned PDF of src at dest, with what was covered; refused when anything identifying is still readable."""
    from PIL import Image, ImageDraw
    terms, phones = identity_terms(cur, sender)
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        pages = page_images(src, media, work)
        if not pages:
            raise ValueError("couldn't read the file's pages")
        cleaned, covered, codes = [], 0, 0
        for p in pages:
            img = Image.open(p).convert("RGB")
            draw = ImageDraw.Draw(img)
            for w, _ in to_cover(ocr_words(p), terms, phones):
                draw.rectangle([w["x"] - 3, w["y"] - 3, w["x"] + w["w"] + 3, w["y"] + w["h"] + 3], fill="white")
                covered += 1
            for x0, y0, x1, y1 in qr_boxes(img):
                draw.rectangle([x0 - 8, y0 - 8, x1 + 8, y1 + 8], fill="white")
                covered += 1
                codes += 1
            cleaned.append(img)
        # Read the cleaned pages again: nothing that names the sender may survive.
        left = []
        for i, img in enumerate(cleaned):
            q = work / f"check-{i}.png"
            img.save(q)
            left += [w["text"] for w, _ in to_cover(ocr_words(q), terms, phones)
                     if not w["text"].endswith(":") and re.sub(r"\W", "", w["text"].lower()) not in LABEL_WORDS]
        if left:
            raise ValueError(f"still readable after cleaning: {', '.join(sorted(set(left))[:5])}")
        dest.parent.mkdir(parents=True, exist_ok=True)
        cleaned[0].save(dest, "PDF", save_all=True, append_images=cleaned[1:], resolution=150)
        previews.mkdir(parents=True, exist_ok=True)
        shown = []
        for i, img in enumerate(cleaned[:6]):
            pv = previews / f"page-{i + 1}.png"
            small = img.copy()
            small.thumbnail((1100, 1600))
            small.save(pv)
            shown.append(str(pv))
    return {"covered": covered, "codes_covered": codes, "pages": len(cleaned), "previews": shown, "terms_checked": len(terms) + len(phones)}


def neutral_name(original: str, terms: list[str], given: str | None) -> str:
    if given:
        name = re.sub(r"[\\/:*?\"<>|]+", " ", given).strip()
        return name if name.lower().endswith(".pdf") else f"{name}.pdf"
    stem = Path(original).stem.lower()
    for t in sorted(terms, key=len, reverse=True):
        stem = stem.replace(t, " ")
    stem = re.sub(r"\d{5,}", " ", stem)  # stock ids and serials
    stem = re.sub(r"[\s_.-]+", " ", stem).strip()
    return f"{stem.capitalize() if len(stem) >= 4 else 'Document'}.pdf"


# ---------- attach ----------

def cli(*args: str, timeout: int = 300) -> dict:
    r = subprocess.run([CLI, *args], capture_output=True, text=True, timeout=timeout)
    try:
        answer = json.loads(r.stdout or "{}")
    except ValueError:
        answer = {}
    if r.returncode:
        raise RuntimeError(answer.get("error") or answer.get("rule") or (r.stderr or r.stdout)[-300:] or f"exit {r.returncode}")
    return answer


def attach(draft_id: str, message_id: str, filename: str, name: str | None, dry_run: bool) -> dict:
    cur = db()
    cur.execute("""select d.id, d.item_id, d.state, d.to_kind, m.id as mail_id, m.state as mail_state, m.to_emails, m.cc_emails,
                          m.personalization->'attachments' as current
                     from relay_draft d join mail_message m on m.id = d.mail_message_id where d.id = %s""", (draft_id,))
    draft = cur.fetchone()
    if not draft or draft["mail_state"] != "draft" or draft["state"] not in ("draft", "gmail"):
        return {"error": "That draft isn't open (sent, dropped or not found)."}
    cur.execute("select from_email, personalization->'attachments' as files from mail_message where id = %s", (message_id,))
    src = cur.fetchone()
    if not src:
        return {"error": "That email isn't stored."}
    meta = next((f for f in real_files(src["files"]) if f["filename"] == filename), None)
    if not meta:
        return {"error": f'"{filename}" isn\'t on that email.', "available": [f["filename"] for f in real_files(src["files"])]}
    have = sum(int(f.get("sizeBytes") or 0) for f in draft["current"] or [])
    if have + int(meta.get("sizeBytes") or 0) > MAX_EMAIL_BYTES:
        return {"error": "That would take the email over 20 MB. Leave a file out, or send a link instead."}
    sender = (src["from_email"] or "").lower()
    recipients = {a.lower() for a in (draft["to_emails"] or []) + (draft["cc_emails"] or [])}
    side = side_of(cur, sender)
    # A file someone sent us, going to anyone else, is cleaned of who sent it.
    third_party = side not in ("us", "signed") and sender not in recipients
    media = meta.get("mediaType") or ""
    if third_party and media not in CLEANABLE:
        return {"error": f"This {Path(filename).suffix or 'file'} came from {sender} and would go to someone else. Only PDFs and images can be "
                         "cleaned of who sent them; ask Alex whether to send it, or to make a PDF of it first."}
    with tempfile.TemporaryDirectory() as tmp:  # the original stays out of every store; only what is attached is kept
        got = cli("attachment", "get", message_id, filename, "--out", str(Path(tmp) / Path(filename).name))
        return _attach_got(cur, draft, got, filename, name, media, sender, side, third_party, dry_run, draft_id)


def _attach_got(cur, draft, got, filename, name, media, sender, side, third_party, dry_run, draft_id) -> dict:
    path = Path(got["path"])
    result: dict = {"draft_id": draft_id, "from": sender, "side": side, "cleaned": third_party}
    if third_party:
        sha = got.get("sha256", "x")[:16]
        terms, _ = identity_terms(cur, sender)
        final = neutral_name(filename, terms, name)
        dest = CLEAN_STORE / sha / final
        if dest.exists():
            dest.unlink()
        try:
            result.update(clean(path, media, sender, cur, dest, CLEAN_STORE / sha / "preview"))
        except (ValueError, subprocess.SubprocessError, OSError) as exc:
            return {"error": f"Couldn't clean it safely ({str(exc)[:200]}), so nothing was attached. Ask Alex."}
        path = dest
    result.update({"file": path.name, "size_kb": round(path.stat().st_size / 1024)})
    if dry_run:
        return {**result, "dry_run": True}
    cli("attachment", "add", draft["mail_id"], str(path), timeout=120)
    return {**result, "attached": True}


def upload_file(raw: str, root: Path = UPLOADS) -> Path | str:
    """The uploaded file at raw, or why it can't be attached. Only a regular file inside the uploads folder (links refused)."""
    path = Path(raw)
    if not path.is_absolute():
        return "Give the upload's full path (it starts with /root/.claude-alex/uploads/)."
    try:
        real, base = path.resolve(strict=True), root.resolve(strict=True)
    except (OSError, RuntimeError):
        return "That upload isn't on the server (it may have been cleared). Ask Alex to upload it again."
    if path.is_symlink() or base not in real.parents:
        return "Only files Alex uploaded in his Claude chat can be attached this way."
    if not real.is_file():
        return "That isn't a file."
    if real.suffix.lower() not in UPLOAD_TYPES:
        return f"A {real.suffix or 'file without a type'} can't be attached; send a PDF, image or Office document."
    if real.stat().st_size == 0:
        return "That file is empty."
    return real


def upload_name(path: Path, given: str | None) -> str:
    """The name it goes out under: Alex's name for it, else the uploaded name without the chat's 8-character prefix."""
    stem = given.strip() if given and given.strip() else re.sub(r"^[0-9a-f]{8}-", "", path.name)
    stem = re.sub(r"[/\\\x00-\x1f]", "", stem).strip() or "Document"
    return stem if Path(stem).suffix.lower() == path.suffix.lower() else f"{stem}{path.suffix.lower()}"


def attach_upload(draft_id: str, raw: str, name: str | None, dry_run: bool) -> dict:
    found = upload_file(raw)
    if isinstance(found, str):
        return {"error": found}
    cur = db()
    cur.execute("""select d.state, m.id as mail_id, m.state as mail_state, m.personalization->'attachments' as current
                     from relay_draft d join mail_message m on m.id = d.mail_message_id where d.id = %s""", (draft_id,))
    draft = cur.fetchone()
    if not draft or draft["mail_state"] != "draft" or draft["state"] not in ("draft", "gmail"):
        return {"error": "That draft isn't open (sent, dropped or not found)."}
    size = found.stat().st_size
    if sum(int(f.get("sizeBytes") or 0) for f in draft["current"] or []) + size > MAX_EMAIL_BYTES:
        return {"error": "That would take the email over 20 MB. Leave a file out, or send a link instead."}
    final = upload_name(found, name)
    result = {"draft_id": draft_id, "file": final, "size_kb": round(size / 1024), "side": "alex", "cleaned": False}
    if dry_run:
        return {**result, "dry_run": True}
    with tempfile.TemporaryDirectory() as tmp:  # the mail tool keeps its own copy, under the name it goes out with
        copy = Path(tmp) / final
        copy.write_bytes(found.read_bytes())
        cli("attachment", "add", draft["mail_id"], str(copy), timeout=120)
    return {**result, "attached": True}


def detach(draft_id: str, sha: str) -> dict:
    cur = db()
    cur.execute("select m.id from relay_draft d join mail_message m on m.id = d.mail_message_id where d.id = %s and m.state = 'draft'", (draft_id,))
    row = cur.fetchone()
    if not row:
        return {"error": "That draft isn't open."}
    cli("attachment", "remove", row["id"], sha, timeout=120)
    return {"detached": sha}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("list"); a.add_argument("--item", required=True)
    b = sub.add_parser("attach"); b.add_argument("--draft", required=True); b.add_argument("--message", required=True)
    b.add_argument("--file", required=True); b.add_argument("--name"); b.add_argument("--dry-run", action="store_true")
    u = sub.add_parser("attach-upload"); u.add_argument("--draft", required=True); u.add_argument("--path", required=True)
    u.add_argument("--name"); u.add_argument("--dry-run", action="store_true")
    c = sub.add_parser("detach"); c.add_argument("--draft", required=True); c.add_argument("--sha256", required=True)
    args = ap.parse_args(argv)
    try:
        if args.cmd == "list":
            r = list_files(args.item)
        elif args.cmd == "attach":
            r = attach(args.draft, args.message, args.file, args.name, args.dry_run)
        elif args.cmd == "attach-upload":
            r = attach_upload(args.draft, args.path, args.name, args.dry_run)
        else:
            r = detach(args.draft, args.sha256)
    except (RuntimeError, subprocess.SubprocessError, OSError, psycopg2.Error) as exc:
        r = {"error": str(exc)[:300]}
    return out(r, 1 if "error" in r else 0)


if __name__ == "__main__":
    sys.exit(main())
