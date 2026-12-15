#!/usr/bin/env python3
"""Render standalone HTML preview or sent receipt cards for gmail-apply screenshots."""

import argparse
import html
import json
import os
import re
import sys
from datetime import datetime, timezone


def md_to_html(md: str) -> str:
    blocks = re.split(r"\n{2,}", md.strip())
    out: list[str] = []
    for block in blocks:
        text = block.strip()
        if not text:
            continue
        lines = [line.strip() for line in text.splitlines() if line.strip()]
        if all(re.match(r"^[-*]\s+", line) for line in lines):
            items = "".join(
                f"<li>{inline_md(re.sub(r'^[-*]\\s+', '', line))}</li>" for line in lines
            )
            out.append(f"<ul>{items}</ul>")
        else:
            joined = "<br>".join(inline_md(line) for line in lines)
            out.append(f"<p>{joined}</p>")
    return "\n".join(out)


def inline_md(text: str) -> str:
    escaped = html.escape(text, quote=True)
    escaped = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", escaped)
    escaped = re.sub(
        r"\[([^\]]+)\]\((https?://[^\s)]+)\)",
        r'<a href="\2">\1</a>',
        escaped,
    )
    return escaped


def render_card(mode: str, meta: dict, body_md: str, company: str, role: str) -> str:
    is_receipt = mode == "receipt"
    bg = "#064e3b" if is_receipt else "#0f172a"
    banner_bg = "#065f46" if is_receipt else "#1e293b"
    badge_bg = "#34d399" if is_receipt else "#f59e0b"
    badge_fg = "#064e3b" if is_receipt else "#111827"
    badge_text = "SENT VIA GMAIL" if is_receipt else "AWAITING /done APPROVAL"
    heading = "Gmail Application Dispatched" if is_receipt else "Gmail Application Draft Preview"

    sender = html.escape(str(meta.get("sender_email") or meta.get("from") or "Authenticated Gmail Account"))
    to_addr = html.escape(str(meta.get("to") or ""))
    cc_list = meta.get("cc") or []
    cc_str = html.escape(", ".join(cc_list) if isinstance(cc_list, list) else str(cc_list))
    subject = html.escape(str(meta.get("subject") or ""))
    draft_id = html.escape(str(meta.get("draft_id") or ""))
    msg_id = html.escape(str(meta.get("message_id") or ""))
    thread_id = html.escape(str(meta.get("thread_id") or ""))
    sent_at = html.escape(str(meta.get("sent_at") or datetime.now(timezone.utc).isoformat()))
    attachment = html.escape(os.path.basename(str(meta.get("attachment") or "")))
    title_suffix = f" — {html.escape(company)} ({html.escape(role)})" if company else ""

    rows = [
        f'<div class="row"><span class="lbl">From</span><span>{sender}</span></div>',
        f'<div class="row"><span class="lbl">To</span><span><strong>{to_addr}</strong></span></div>',
    ]
    if cc_str:
        rows.append(f'<div class="row"><span class="lbl">CC</span><span>{cc_str}</span></div>')
    rows.append(f'<div class="row"><span class="lbl">Subject</span><span><strong>{subject}</strong></span></div>')
    if draft_id:
        rows.append(f'<div class="row"><span class="lbl">Draft ID</span><span><code>{draft_id}</code></span></div>')
    if is_receipt:
        rows.append(f'<div class="row"><span class="lbl">Sent At</span><span>{sent_at}</span></div>')
        if msg_id:
            rows.append(f'<div class="row"><span class="lbl">Message ID</span><span><code>{msg_id}</code></span></div>')
        if thread_id:
            rows.append(f'<div class="row"><span class="lbl">Thread ID</span><span><code>{thread_id}</code></span></div>')

    att_html = f'<span class="pill">📎 {attachment}</span>' if attachment else "<span>None</span>"

    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>{heading}</title>
  <style>
    * {{ box-sizing: border-box; }}
    body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: {bg}; color: #0f172a; margin: 0; padding: 28px; }}
    .card {{ max-width: 800px; margin: 0 auto; background: #ffffff; border-radius: 12px; box-shadow: 0 12px 32px rgba(0,0,0,0.35); overflow: hidden; }}
    .banner {{ background: {banner_bg}; color: #f8fafc; padding: 16px 24px; display: flex; justify-content: space-between; align-items: center; gap: 12px; }}
    .badge {{ background: {badge_bg}; color: {badge_fg}; font-weight: 700; font-size: 12px; padding: 5px 11px; border-radius: 999px; white-space: nowrap; }}
    .meta {{ padding: 18px 24px; background: #f8fafc; border-bottom: 1px solid #e2e8f0; font-size: 14px; line-height: 1.6; }}
    .row {{ display: flex; gap: 12px; margin-bottom: 4px; }}
    .lbl {{ width: 96px; color: #64748b; font-weight: 600; flex-shrink: 0; }}
    .body {{ padding: 24px; font-size: 15px; line-height: 1.62; color: #1e293b; }}
    .body p {{ margin: 0 0 14px 0; }}
    .body ul {{ margin: 0 0 14px 18px; padding: 0; }}
    .body li {{ margin-bottom: 6px; }}
    .footer {{ padding: 14px 24px; background: #f1f5f9; border-top: 1px solid #e2e8f0; font-size: 13px; color: #475569; }}
    .pill {{ display: inline-block; background: #e0f2fe; color: #0369a1; border-radius: 6px; padding: 3px 9px; font-weight: 600; }}
    code {{ background: #e2e8f0; padding: 1px 5px; border-radius: 4px; font-size: 12.5px; }}
  </style>
</head>
<body>
  <div class="card">
    <div class="banner">
      <div><strong>{heading}</strong>{title_suffix}</div>
      <span class="badge">{badge_text}</span>
    </div>
    <div class="meta">
      {''.join(rows)}
    </div>
    <div class="body">
      {md_to_html(body_md)}
    </div>
    <div class="footer">
      <strong>Attachments:</strong> {att_html}
    </div>
  </div>
</body>
</html>
"""


def main() -> int:
    parser = argparse.ArgumentParser(description="Render HTML email card for CDP verification screenshot")
    parser.add_argument("mode", choices=["preview", "receipt"], help="Card rendering mode")
    parser.add_argument("--draft-json", default=None, help="JSON file with to/cc/subject/draft_id/attachment")
    parser.add_argument("--receipt-json", default=None, help="Sent receipt JSON file (optional; overlaid on draft metadata)")
    parser.add_argument("--body-file", required=True, help="UTF-8 Markdown email body file")
    parser.add_argument("--company", default="", help="Company name")
    parser.add_argument("--role", default="", help="Role title")
    parser.add_argument("--out", required=True, help="Output HTML file path")
    args = parser.parse_args()

    if not args.draft_json and not args.receipt_json:
        parser.error("at least one of --draft-json or --receipt-json is required")

    meta: dict = {}
    if args.draft_json:
        with open(args.draft_json, "r", encoding="utf-8") as fh:
            meta.update(json.load(fh))
    if args.receipt_json:
        with open(args.receipt_json, "r", encoding="utf-8") as fh:
            meta.update(json.load(fh))

    with open(args.body_file, "r", encoding="utf-8") as fh:
        body_md = fh.read()

    doc = render_card(args.mode, meta, body_md, args.company, args.role)
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        fh.write(doc)
    print(f"RENDERED: {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
