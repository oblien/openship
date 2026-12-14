"""Postfix pipe transport. Mail, envelope and SASL identity arrive as data only."""
import base64
import hashlib
import http.client
import json
import re
import sys
from email import policy
from email.parser import BytesParser
from pathlib import Path
from urllib.parse import urlsplit

CONFIG = Path("/etc/postfix/openship-api")
MAX_BYTES = 8 * 1024 * 1024
MAX_FILE = 2 * 1024 * 1024
MAX_COMBINED = 5 * 1024 * 1024
MAX_FILES = 10
ADDRESS = re.compile(r"[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}", re.ASCII)


class InvalidMail(ValueError):
    pass


def address(value):
    if not isinstance(value, str) or len(value) > 254 or not ADDRESS.fullmatch(value):
        raise InvalidMail("Invalid mailbox address")
    return value


def header_addresses(message, field):
    values = message.get_all(field, [])
    if len(values) > 1 or any(header.defects for header in values):
        raise InvalidMail("Invalid address header")
    return [address(item.addr_spec) for header in values for item in header.addresses]


def thread_ids(message, header):
    values = message.get_all(header, [])
    if not values:
        return []
    ids = str(values[0]).split()
    if (len(values) != 1 or not ids or len(ids) > 32 or len(" ".join(ids)) > 986 or
            any(not token.isascii() or len(token) > 254 or
                not re.fullmatch(r"<[!-;=?A-~]+@[!-;=?A-~]+>", token) for token in ids)):
        raise InvalidMail("Invalid or oversized " + header)
    return ids


def add_content(message, payload):
    parent = thread_ids(message, "In-Reply-To")
    if len(parent) > 1:
        raise InvalidMail("Expected a single In-Reply-To")
    if parent:
        payload["inReplyTo"] = parent[0]
    refs = thread_ids(message, "References")
    if refs:
        payload["references"] = refs

    files, seen_ids = [], set()
    total = 0
    for part in message.walk():
        mime = part.get_content_type()
        if part.defects or any(len(part.get_all(header, [])) > 1 for header in
                               ("Content-Type", "Content-Disposition", "Content-ID", "Content-Transfer-Encoding")):
            raise InvalidMail("Invalid MIME part")
        if part.is_multipart():
            if mime not in ("multipart/mixed", "multipart/alternative", "multipart/related") or part.get_filename():
                raise InvalidMail("Unsupported multipart content")
            continue
        if part.get_content_maintype() in ("message", "multipart") or mime == "text/calendar":
            raise InvalidMail("Unsupported MIME content")
        name = part.get_filename()
        disposition = part.get_content_disposition()
        field = {"text/plain": "text", "text/html": "html"}.get(mime)
        if field and name is None and disposition in (None, "inline"):
            body = part.get_content()
            if field in payload or part.defects or not isinstance(body, str) or len(body) > 250000:
                raise InvalidMail("Invalid, duplicate or oversized body")
            if body:
                payload[field] = body
            continue

        if len(files) >= MAX_FILES or disposition not in (None, "attachment", "inline"):
            raise InvalidMail("Unsupported attachment or too many files")
        raw_id = str(part.get("Content-ID", "")).strip()
        inline = disposition == "inline" or (raw_id and disposition is None)
        item = {"contentType": mime, "disposition": "inline" if inline else "attachment"}
        if inline:
            cid = raw_id[1:-1] if raw_id.startswith("<") and raw_id.endswith(">") else raw_id
            if (not mime.startswith("image/") or not re.fullmatch(r"[\w.+@-]{1,78}", cid, re.ASCII)
                    or cid.lower() in seen_ids):
                raise InvalidMail("Inline images need a unique Content-ID")
            seen_ids.add(cid.lower())
            item["contentId"] = cid
            if not name:
                name = "image-" + str(len(files) + 1) + "." + part.get_content_subtype()
        if not name or len(name.encode()) > 255 or re.search(r"[/\\\x00-\x1f\x7f]", name):
            raise InvalidMail("Invalid attachment filename")
        data = part.get_payload(decode=True)
        if not data or part.defects:
            raise InvalidMail("Invalid attachment encoding")
        total += len(data)
        if len(data) > MAX_FILE or total > MAX_COMBINED:
            raise InvalidMail("Attachment limit is 2 MiB per file and 5 MiB combined")
        item.update(filename=name, content=base64.b64encode(data).decode("ascii"))
        files.append(item)
    if not ("text" in payload or "html" in payload) or (seen_ids and "html" not in payload):
        raise InvalidMail("A text or HTML body is required for email and HTML for inline images")
    if files:
        payload["attachments"] = files


def submission(raw, login, sender, recipients, queue_id):
    sender = address(sender)
    if address(login).lower() != sender.lower():
        raise InvalidMail("Sender must match the authenticated mailbox")
    if len(raw) > MAX_BYTES or not 1 <= len(recipients) <= 50:
        raise InvalidMail("Mail exceeds relay limits")
    message = BytesParser(policy=policy.default).parsebytes(raw)
    if [s.lower() for s in header_addresses(message, "From")] != [sender.lower()]:
        raise InvalidMail("From must match the authenticated mailbox")
    if len(message.get_all("Subject", [])) != 1:
        raise InvalidMail("A subject is required")
    subject = str(message["Subject"])
    if not 1 <= len(subject) <= 998 or re.search(r"[\x00-\x1f\x7f]", subject):
        raise InvalidMail("Invalid subject")

    payload = {"from": sender, "subject": subject, "to": []}
    from_name = message["From"].addresses[0].display_name.strip()
    if from_name:
        if len(from_name) > 128 or re.search(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]", from_name):
            raise InvalidMail("Invalid sender display name")
        payload["fromName"] = from_name
    visible_to = {s.lower() for s in header_addresses(message, "To")}
    visible_cc = {s.lower() for s in header_addresses(message, "Cc")}
    # Only the accepted envelope may deliver. Unlisted recipients stay blind.
    for recipient in sorted(set(map(address, recipients))):
        field = "to" if recipient.lower() in visible_to else "cc" if recipient.lower() in visible_cc else "bcc"
        payload.setdefault(field, []).append(recipient)
    reply_to = header_addresses(message, "Reply-To")
    if len(reply_to) > 50:
        raise InvalidMail("Too many Reply-To addresses")
    if reply_to:
        payload["replyTo"] = reply_to

    add_content(message, payload)
    # Postfix retries the same queued bytes. Its Received stamp also distinguishes
    # a later submission of identical content if a short queue ID is recycled.
    digest = hashlib.sha256(raw)
    # The raw message already covers the name. Keep retry keys stable for
    # messages queued before this relay began forwarding display names.
    retry_payload = {key: value for key, value in payload.items() if key != "fromName"}
    for item in [queue_id, json.dumps(retry_payload, sort_keys=True)]:
        digest.update(item.encode("utf-8") + b"\0")
    payload["idempotencyKey"] = digest.hexdigest()
    return payload


def deliver(config, payload):
    url = urlsplit(config["apiOrigin"])
    if url.scheme == "https":
        client = http.client.HTTPSConnection(url.hostname, url.port, timeout=25)
    elif url.scheme == "http" and url.hostname in ("localhost", "127.0.0.1", "::1"):
        client = http.client.HTTPConnection(url.hostname, url.port, timeout=25)
    else:
        raise ValueError("Invalid configured Cloud origin")
    try:
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
        if len(body) > MAX_BYTES:
            raise InvalidMail("Submission exceeds 8 MiB")
        client.request("POST", "/api/mail/send", body, {
            "Content-Type": "application/json", "Authorization": "Bearer " + config["key"],
        })
        res = client.getresponse()
        if res.status == 202:
            receipt = json.loads(res.read(16384))
            if isinstance(receipt, dict) and isinstance(receipt.get("id"), str) and receipt["id"]:
                if receipt.get("state") in ("failed", "bounced", "suppressed", "complained"):
                    raise InvalidMail("Cloud declined delivery")
                if receipt.get("state") in ("queued", "dispatching", "unknown", "accepted", "delivered", "delayed"):
                    return
        if res.status == 409:
            error = json.loads(res.read(16384))
            if error.get("code") == "mail_idempotency_conflict":
                raise InvalidMail("Cloud rejected the retry identity")
            if error.get("code") == "mail_direct_keys_active":
                raise InvalidMail("Switch to the OpenShip API relay and revoke direct sending keys to send attachments")
        if res.status in (400, 413, 422):
            raise InvalidMail("Cloud declined this message")
        raise OSError("Cloud relay unavailable")
    finally:
        client.close()


def main(args):
    binding, queue_id, login, sender, *recipients = args
    try:
        payload = submission(sys.stdin.buffer.read(MAX_BYTES + 1), login, sender, recipients, queue_id)
    except InvalidMail as error:
        print("5.6.0 " + str(error))
        return 65
    except (ValueError, TypeError, LookupError, RecursionError):
        print("5.6.0 Message or sender is unsupported by this API relay")
        return 65
    try:
        domain = sender.rsplit("@", 1)[1].lower()
        settings = json.loads((CONFIG / (domain + ".json")).read_text())
        if settings["binding"] != binding:
            print("5.7.1 Mailbox domain no longer belongs to this connection")
            return 77
        deliver(settings, payload)
        return 0
    except InvalidMail as error:
        print("5.6.0 " + str(error))
        return 65
    except Exception:
        # Postfix retries the same submission after ambiguous or temporary errors.
        print("4.3.0 OpenShip API relay temporarily unavailable")
        return 75


if __name__ == "__main__":
    import resource
    resource.setrlimit(resource.RLIMIT_AS, (192 << 20, 192 << 20))
    resource.setrlimit(resource.RLIMIT_CPU, (12, 12))
    sys.exit(main(sys.argv[1:]))
