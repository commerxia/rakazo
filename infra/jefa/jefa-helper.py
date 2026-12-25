#!/usr/bin/env python3
"""Small helper for provision-agency.sh: the agencies.json registry and cron arithmetic.

Run with `python3 -I` so nothing in the working directory is importable.

  jefa-helper.py registry-get   <registry> <slug>            -> JSON entry or exit 1
  jefa-helper.py registry-list  <registry>                   -> table on stdout
  jefa-helper.py registry-slugs <registry>                   -> one slug per line
  jefa-helper.py registry-put   <registry> <json-entry>      -> upserts by slug (keeps createdAt)
  jefa-helper.py registry-del   <registry> <slug>
  jefa-helper.py next-index     <registry>                   -> smallest free n >= 1
  jefa-helper.py next-cron      <cron> <timezone> [from-iso] -> next run as UTC ISO-8601
"""

import json
import os
import sys
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo


def load(path):
    if not os.path.exists(path):
        return {"agencies": []}
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
    data.setdefault("agencies", [])
    return data


def save(path, data):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=2, sort_keys=True)
        handle.write("\n")
    os.replace(tmp, path)


def find(data, slug):
    for entry in data["agencies"]:
        if entry.get("slug") == slug:
            return entry
    return None


def cron_field(spec, lo, hi):
    """The set of values a five-field cron entry allows: *, a, a-b, */n, a-b/n and lists."""
    values = set()
    for part in spec.split(","):
        step = 1
        if "/" in part:
            part, step_text = part.split("/", 1)
            step = int(step_text)
        if part == "*":
            start, end = lo, hi
        elif "-" in part:
            start_text, end_text = part.split("-", 1)
            start, end = int(start_text), int(end_text)
        else:
            start = end = int(part)
        values.update(range(start, end + 1, step))
    return values


def next_cron(cron, zone_name, start):
    fields = cron.split()
    if len(fields) != 5:
        raise SystemExit("cron needs five fields")
    minutes = cron_field(fields[0], 0, 59)
    hours = cron_field(fields[1], 0, 23)
    days = cron_field(fields[2], 1, 31)
    months = cron_field(fields[3], 1, 12)
    # cron: 0 or 7 is Sunday; Python: Monday is 0.
    weekdays = {(d % 7) for d in cron_field(fields[4], 0, 7)}
    zone = ZoneInfo(zone_name)
    local = start.astimezone(zone).replace(second=0, microsecond=0) + timedelta(minutes=1)
    limit = local + timedelta(days=400)
    while local < limit:
        if local.month not in months:
            local = (local.replace(day=1, hour=0, minute=0) + timedelta(days=32)).replace(day=1)
            continue
        if local.day not in days or ((local.weekday() + 1) % 7) not in weekdays:
            local = local.replace(hour=0, minute=0) + timedelta(days=1)
            continue
        if local.hour not in hours:
            local = local.replace(minute=0) + timedelta(hours=1)
            continue
        if local.minute not in minutes:
            local += timedelta(minutes=1)
            continue
        return local.astimezone(timezone.utc)
    raise SystemExit("cron has no run within 400 days")


def main(argv):
    if len(argv) < 2:
        sys.stderr.write(__doc__)
        return 2
    command = argv[1]
    if command == "registry-get":
        entry = find(load(argv[2]), argv[3])
        if entry is None:
            return 1
        print(json.dumps(entry))
    elif command == "registry-list":
        data = load(argv[2])
        rows = [("SLUG", "STATUS", "WEB_PORT", "AGENCY_ID", "ORG_ID", "OWNER_EMAIL", "CREATED")]
        for entry in sorted(data["agencies"], key=lambda e: e.get("index", 0)):
            rows.append(
                tuple(
                    str(entry.get(key, ""))
                    for key in ("slug", "status", "webPort", "agencyId", "orgId", "ownerEmail", "createdAt")
                )
            )
        widths = [max(len(row[i]) for row in rows) for i in range(len(rows[0]))]
        for row in rows:
            print("  ".join(cell.ljust(widths[i]) for i, cell in enumerate(row)).rstrip())
    elif command == "registry-slugs":
        for entry in sorted(load(argv[2])["agencies"], key=lambda e: e.get("index", 0)):
            print(entry["slug"])
    elif command == "registry-put":
        data = load(argv[2])
        entry = json.loads(argv[3])
        existing = find(data, entry["slug"])
        if existing is None:
            # The first write pins the slug (status "provisioning"); createdAt is set here once.
            entry.setdefault("createdAt", datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))
            data["agencies"].append(entry)
        else:
            entry.pop("createdAt", None)
            existing.update(entry)
        save(argv[2], data)
    elif command == "registry-del":
        data = load(argv[2])
        data["agencies"] = [e for e in data["agencies"] if e.get("slug") != argv[3]]
        save(argv[2], data)
    elif command == "next-index":
        used = {int(e.get("index", 0)) for e in load(argv[2])["agencies"]}
        n = 1
        while n in used:
            n += 1
        print(n)
    elif command == "next-cron":
        start = datetime.fromisoformat(argv[4]) if len(argv) > 4 else datetime.now(timezone.utc)
        if start.tzinfo is None:
            start = start.replace(tzinfo=timezone.utc)
        print(next_cron(argv[2], argv[3], start).strftime("%Y-%m-%dT%H:%M:%SZ"))
    else:
        sys.stderr.write(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
