#!/usr/bin/env python3
"""Validate email application payloads and attachments for gmail-apply."""

import argparse
import os
import re
import sys

EMAIL_RE = re.compile(r"^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$")

FORBIDDEN_SEGMENTS = {
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".config",
    ".gemini",
    ".git",
    ".env",
    "id_rsa",
    "id_ed25519",
    "credentials",
    "plugin-secrets",
}
ALLOWED_EXTS = {".pdf", ".doc", ".docx", ".txt"}
MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

PLACEHOLDER_PATTERNS = [
    re.compile(r"\[(?:Company|Role|Your Name|Hiring Manager|Insert|TODO|TBD)\]", re.IGNORECASE),
    re.compile(r"<(?:YOUR_|PLACEHOLDER|INSERT_)", re.IGNORECASE),
]

SECRET_LEAK_PATTERNS = [
    re.compile(r"GCLI_ACCESS_TOKEN\s*=", re.IGNORECASE),
    re.compile(r"BEGIN (?:RSA|OPENSSH|EC) PRIVATE KEY"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{30,}\b"),
    re.compile(r"\bsk-[0-9A-Za-z]{20,}\b"),
    re.compile(r"\b\d{8,10}:[A-Za-z0-9_-]{30,}\b"),  # Telegram bot token shape
]


def validate_attachment(att_path: str, workspace_dir: str | None) -> list[str]:
    errors: list[str] = []
    try:
        real = os.path.realpath(os.path.expanduser(att_path))
    except OSError as exc:
        return [f"Cannot resolve attachment '{att_path}': {exc}"]

    if not os.path.isfile(real):
        return [f"Attachment does not exist or is not a regular file: {real}"]

    size = os.path.getsize(real)
    if size == 0:
        errors.append(f"Attachment is 0 bytes: {real}")
    elif size > MAX_ATTACHMENT_BYTES:
        errors.append(f"Attachment exceeds 10 MB ({size / (1024 * 1024):.2f} MB): {real}")

    parts = set(real.split(os.sep))
    bad_parts = sorted(parts & FORBIDDEN_SEGMENTS)
    if bad_parts:
        errors.append(f"Blocked sensitive path segment(s) {bad_parts} in {real}")

    base = os.path.basename(real).lower()
    if base.startswith(".env") or any(w in base for w in ("secret", "token", "credential", "private_key")):
        errors.append(f"Blocked sensitive attachment filename: {base}")

    _, ext = os.path.splitext(base)
    if ext not in ALLOWED_EXTS:
        errors.append(f"Unsupported extension '{ext}'; allowed: {sorted(ALLOWED_EXTS)}")
    elif ext == ".pdf":
        with open(real, "rb") as fh:
            header = fh.read(5)
        if header != b"%PDF-":
            errors.append(f"Attachment has .pdf extension but invalid PDF header: {real}")

    if workspace_dir:
        real_ws = os.path.realpath(workspace_dir)
        if real != real_ws and not real.startswith(real_ws + os.sep):
            errors.append(f"Attachment {real} escapes workspace root {real_ws}")

    return errors


def validate_payload(args: argparse.Namespace) -> tuple[list[str], list[str], int]:
    errors: list[str] = []
    warnings: list[str] = []

    for label, raw_list in [("To", [args.to]), ("CC", args.cc or [])]:
        for raw_entry in raw_list:
            if any(ch in raw_entry for ch in ("\r", "\n", "\x00")):
                errors.append(f"Header injection control character detected in {label}")
                continue
            for addr in [a.strip() for a in raw_entry.split(",") if a.strip()]:
                if not EMAIL_RE.match(addr):
                    errors.append(f"Invalid {label} email address: '{addr}'")

    if any(ch in args.subject for ch in ("\r", "\n", "\x00")):
        errors.append("Header injection control character detected in Subject")
    subj = " ".join(args.subject.split()).strip()
    if not subj:
        errors.append("Email subject must not be empty")
    elif len(subj) > 120:
        warnings.append(f"Subject is long ({len(subj)} chars); aim for <= 100 chars")

    if not os.path.isfile(args.body_file):
        errors.append(f"Body file not found: {args.body_file}")
        word_count = 0
    else:
        with open(args.body_file, "r", encoding="utf-8") as fh:
            body = fh.read()
        stripped = body.strip()
        words = stripped.split()
        word_count = len(words)
        if word_count < 15:
            errors.append(f"Email body too short ({word_count} words; minimum 15)")
        elif word_count > 220:
            warnings.append(f"Email body is {word_count} words; tighten to <= 180 words for clarity")

        for pat in PLACEHOLDER_PATTERNS:
            if pat.search(stripped):
                errors.append(f"Unreplaced template placeholder matching {pat.pattern}")

        for pat in SECRET_LEAK_PATTERNS:
            if pat.search(stripped):
                errors.append(f"Potential secret/token leak detected in email body ({pat.pattern})")

    if args.attachment:
        errors.extend(validate_attachment(args.attachment, args.workspace))

    return errors, warnings, word_count


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate email draft payload & attachment for gmail-apply")
    parser.add_argument("--to", required=True, help="Recipient email address(es), comma-separated")
    parser.add_argument("--cc", action="append", help="Optional CC email address(es)")
    parser.add_argument("--subject", required=True, help="Email subject line")
    parser.add_argument("--body-file", required=True, help="UTF-8 Markdown/text email body file")
    parser.add_argument("--attachment", help="Optional attachment path (e.g. working/resume.pdf)")
    parser.add_argument("--workspace", help="Job workspace root for containment check")
    args = parser.parse_args()

    errors, warnings, word_count = validate_payload(args)
    for warn in warnings:
        print(f"WARNING: {warn}", file=sys.stderr)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1

    print(f"VALID: to={args.to} subject_len={len(args.subject.strip())} words={word_count}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
