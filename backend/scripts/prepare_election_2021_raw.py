#!/usr/bin/env python3
"""Build the 2021 federal election raw dataset (same shape as the 2025 raw
JSON kept for fastCanadianElectionView) and store it under the backend:

    data/raw/election-2021/ridings.json
    data/raw/election-2021/results.json
    data/raw/election-2021/polls/<ed>.json
    data/raw/election-2021/info.json

Pipeline: download Elections Canada 44th General Election official voting
results (tables 11/12), the poll-by-poll (by polling station) files, and the
2021 Federal Electoral District / Polling Division boundary shapefiles into a
temporary directory, parse/join them (same approach as
fastCanadianElectionView's build_data.py, adapted to the 2021 file layouts)
and write the prepared JSON with the backend. Afterwards
`node scripts/prepare_election.mjs data/raw/election-2021
data/derived/elections/2021` turns it into the served binary/JSON files.

The 2021 shapefiles share the Elections Canada Lambert Conformal Conic
projection (GRS80) used by the 2025 files, and coordinates are stored relative
to the same fixed map-space origin [6338679, 3370939].

Usage: python3 scripts/prepare_election_2021_raw.py
"""

import csv
import io
import json
import math
import os
import re
import struct
import sys
import tempfile
import urllib.request
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
RAW = os.path.join(ROOT, "data", "raw", "election-2021")

ORIGIN = [6338679, 3370939]
EXTENT = [-2680477.51, -2712066.03, 2680477.61, 2712065.85]

ED_TOLERANCE = 40.0
POLL_TOLERANCE = 15.0

UA = "situation-monitor-canada/0.1 (data preparation)"
SOURCES = {
    "table11.csv": "https://open.canada.ca/data/dataset/065439a9-c194-4259-9c95-245a852be4a1/resource/d9ff2144-4591-4ef5-b313-be5012eca3be/download/table_tableau11.csv",
    "table12.csv": "https://open.canada.ca/data/dataset/065439a9-c194-4259-9c95-245a852be4a1/resource/8d6380a6-c1a3-4a19-b2ca-df0228ab4ddd/download/table_tableau12.csv",
    "pollresults.zip": "https://www.elections.ca/res/rep/off/ovr2021app/53/data_donnees/pollresults_resultatsbureauCanada.zip",
    "FED_CA_2021_EN.zip": "https://ftp.maps.canada.ca/pub/elections_elections/Electoral-districts_Circonscription-electorale/Elections_Canada_2021/FED_CA_2021_EN.zip",
    "PD_CA_2021_EN.zip": "https://ftp.maps.canada.ca/pub/elections_elections/Electoral-districts_Circonscription-electorale/Elections_Canada_2021/PD_CA_2021_EN.zip",
}

warnings = []


def warn(msg):
    warnings.append(msg)
    print(f"  ! {msg}")


# --------------------------------------------------------------------------
# download / extract
# --------------------------------------------------------------------------

def fetch(url, dest):
    if os.path.exists(dest) and os.path.getsize(dest) > 0:
        return
    print(f"downloading {os.path.basename(dest)} ...")
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=300) as res, open(dest, "wb") as fh:
        while True:
            chunk = res.read(1 << 20)
            if not chunk:
                break
            fh.write(chunk)


def prepare_sources(work):
    for name, url in SOURCES.items():
        fetch(url, os.path.join(work, name))
    for zip_name, dest in (
        ("FED_CA_2021_EN.zip", "fed"),
        ("PD_CA_2021_EN.zip", "pd"),
    ):
        out = os.path.join(work, dest)
        if not os.path.isdir(out):
            os.makedirs(out, exist_ok=True)
            print(f"extracting {zip_name} ...")
            with zipfile.ZipFile(os.path.join(work, zip_name)) as zf:
                zf.extractall(out)


# --------------------------------------------------------------------------
# shapefile / DBF readers (same approach as fastCanadianElectionView)
# --------------------------------------------------------------------------

def read_shp(path):
    with open(path, "rb") as fh:
        data = fh.read()
    if struct.unpack(">i", data[0:4])[0] != 9994:
        raise ValueError(f"{path}: not a shapefile")
    end = min(struct.unpack(">i", data[24:28])[0] * 2, len(data))
    pos = 100
    while pos < end:
        _num, content_words = struct.unpack(">ii", data[pos:pos + 8])
        pos += 8
        content = data[pos:pos + content_words * 2]
        pos += content_words * 2
        shape_type = struct.unpack("<i", content[0:4])[0]
        if shape_type == 0:
            yield 0, [], []
            continue
        if shape_type != 5:
            raise ValueError(f"{path}: unexpected shape type {shape_type}")
        num_parts, num_points = struct.unpack("<ii", content[36:44])
        parts = list(struct.unpack(f"<{num_parts}i", content[44:44 + num_parts * 4]))
        off = 44 + num_parts * 4
        points = list(struct.unpack(f"<{num_points * 2}d", content[off:off + num_points * 16]))
        yield 5, parts, points


def read_dbf(path, encoding="utf-8"):
    with open(path, "rb") as fh:
        data = fh.read()
    rec_len = struct.unpack("<H", data[10:12])[0]
    header_len = struct.unpack("<H", data[8:10])[0]
    fields = []
    pos = 32
    while data[pos] != 0x0D:
        name = data[pos:pos + 11].split(b"\x00")[0].decode("ascii")
        ftype = chr(data[pos + 11])
        flen = data[pos + 16]
        fdec = data[pos + 17]
        fields.append((name, ftype, flen, fdec))
        pos += 32
    n_records = (len(data) - header_len - 1) // rec_len
    pos = header_len
    out = []
    for _ in range(n_records):
        chunk = data[pos:pos + rec_len]
        pos += rec_len
        if not chunk or chunk[0] == 0x2A:
            continue
        row = {}
        off = 1
        for name, ftype, flen, fdec in fields:
            raw = chunk[off:off + flen]
            off += flen
            text = raw.decode(encoding, errors="replace").strip("\x00 ").strip()
            if ftype in "NF" and text:
                try:
                    row[name] = int(text) if fdec == 0 else float(text)
                except ValueError:
                    row[name] = text
            else:
                row[name] = text
        out.append(row)
    return out


# --------------------------------------------------------------------------
# geometry helpers
# --------------------------------------------------------------------------

def signed_area(pts):
    n = len(pts) // 2
    if n < 3:
        return 0.0
    closed = pts[0] == pts[2 * (n - 1)] and pts[1] == pts[2 * (n - 1) + 1]
    a = 0.0
    last = n - 1 if closed else n
    for i in range(last - 1):
        x0, y0 = pts[2 * i], pts[2 * i + 1]
        x1, y1 = pts[2 * (i + 1)], pts[2 * (i + 1) + 1]
        a += x0 * y1 - x1 * y0
    if not closed:
        a += pts[2 * (n - 1)] * pts[1] - pts[0] * pts[2 * (n - 1) + 1]
    return a / 2.0


def dedupe_ring(pts):
    out = []
    for i in range(0, len(pts), 2):
        x, y = pts[i], pts[i + 1]
        if not out or out[-2] != x or out[-1] != y:
            out.append(x)
            out.append(y)
    if len(out) >= 4 and (out[0] != out[-2] or out[1] != out[-1]):
        out.extend([out[0], out[1]])
    return out


def dp_simplify(pts, tol):
    n = len(pts) // 2
    if n < 3:
        return pts
    tol2 = tol * tol
    keep = bytearray(n)
    keep[0] = keep[n - 1] = 1
    stack = [(0, n - 1)]
    while stack:
        i0, i1 = stack.pop()
        if i1 <= i0 + 1:
            continue
        x0, y0 = pts[i0 * 2], pts[i0 * 2 + 1]
        x1, y1 = pts[i1 * 2], pts[i1 * 2 + 1]
        dx, dy = x1 - x0, y1 - y0
        seg2 = dx * dx + dy * dy
        best_i, best_d2 = -1, tol2
        for i in range(i0 + 1, i1):
            px, py = pts[i * 2], pts[i * 2 + 1]
            if seg2 == 0.0:
                d2 = (px - x0) ** 2 + (py - y0) ** 2
            else:
                t = ((px - x0) * dx + (py - y0) * dy) / seg2
                t = 0.0 if t < 0.0 else (1.0 if t > 1.0 else t)
                qx, qy = x0 + t * dx, y0 + t * dy
                d2 = (px - qx) ** 2 + (py - qy) ** 2
            if d2 > best_d2:
                best_i, best_d2 = i, d2
        if best_i >= 0:
            keep[best_i] = 1
            stack.append((i0, best_i))
            stack.append((best_i, i1))
    out = []
    for i in range(n):
        if keep[i]:
            out.append(pts[i * 2])
            out.append(pts[i * 2 + 1])
    return out


def rings_of_record(parts, points):
    rings = []
    for k, start in enumerate(parts):
        end = parts[k + 1] if k + 1 < len(parts) else len(points) // 2
        ring = points[start * 2:end * 2]
        if len(ring) >= 6:
            rings.append(ring)
    return rings


def assemble_polygons(rings):
    polys = []
    for ring in rings:
        if signed_area(ring) < 0:
            polys.append([ring])
        else:
            if polys:
                polys[-1].append(ring)
            else:
                polys.append([ring])
    return polys


def simplify_polys(polys, tol):
    out = []
    for poly in polys:
        rings = []
        for ring in poly:
            ring = dedupe_ring(ring)
            if len(ring) < 8:
                continue
            ring = dp_simplify(ring, tol)
            if len(ring) < 8:
                continue
            rings.append([round(v, 2) for v in ring])
        if rings:
            out.append(rings)
    return out


def polys_bbox(polys):
    xs, ys = [], []
    for poly in polys:
        for ring in poly:
            xs.extend(ring[0::2])
            ys.extend(ring[1::2])
    if not xs:
        return None
    return [min(xs), min(ys), max(xs), max(ys)]


# --------------------------------------------------------------------------
# results
# --------------------------------------------------------------------------

def split_bilingual(value):
    return value.split("/")[0].strip() if value else ""


def load_party_suffixes(zf):
    pairs = set()
    for name in zf.namelist():
        if not name.endswith(".csv"):
            continue
        with zf.open(name) as fh:
            for row in csv.DictReader(io.TextIOWrapper(fh, encoding="utf-8-sig")):
                en = row["Political Affiliation Name_English/Appartenance politique_Anglais"].strip()
                fr = row["Political Affiliation Name_French/Appartenance politique_Français"].strip()
                pairs.add(f"{en}/{fr}")
    return sorted(pairs, key=len, reverse=True)


def parse_candidate(cell, suffixes):
    text = cell.strip()
    for suffix in suffixes:
        if text.endswith(" " + suffix):
            party = suffix.split("/")[0]
            name = text[: -(len(suffix) + 1)].strip().rstrip("*").strip()
            return " ".join(name.split()), party
    raise ValueError(f"unmatched candidate string: {text!r}")


def parse_name(cell, suffixes):
    name, party = parse_candidate(cell, suffixes)
    if "," in name:
        surname, given = [p.strip() for p in name.split(",", 1)]
        name = f"{given} {surname}".strip()
    return name, party


def load_table11(work):
    out = {}
    with open(os.path.join(work, "table11.csv"), encoding="utf-8-sig", newline="") as fh:
        for row in csv.DictReader(fh):
            ed = int(row["Electoral District Number/Numéro de circonscription"])
            out[ed] = {
                "name": split_bilingual(row["Electoral District Name/Nom de circonscription"]),
                "province": split_bilingual(row["Province"]),
                "electors": int(row["Electors/Électeurs"]),
                "desks": int(row["Polling Stations/Bureaux de scrutin"]),
                "valid": int(row["Valid Ballots/Bulletins valides"]),
                "rejected": int(row["Rejected Ballots/Bulletins rejetés"]),
                "turnout": float(row["Percentage of Voter Turnout/Pourcentage de la participation électorale"]),
                "elected_raw": row.get("Elected Candidate/Candidat élu", "").strip(),
            }
    return out


def load_table12(work, suffixes):
    out = {}
    with open(os.path.join(work, "table12.csv"), encoding="utf-8-sig", newline="") as fh:
        for row in csv.DictReader(fh):
            ed = int(row["Electoral District Number/Numéro de circonscription"])
            name, party = parse_candidate(row["Candidate/Candidat"], suffixes)
            votes = int(row["Votes Obtained/Votes obtenus"])
            pct = float(row["Percentage of Votes Obtained /Pourcentage des votes obtenus"])
            out.setdefault(ed, []).append({"name": name, "party": party, "votes": votes, "pct": pct})
    for cands in out.values():
        cands.sort(key=lambda c: -c["votes"])
    return out


STATION_COLS = {
    "num": "Polling Station Number/Numéro du bureau de scrutin",
    "name": "Polling Station Name/Nom du bureau de scrutin",
    "void": "Void Poll Indicator/Indicateur de bureau supprimé",
    "nopoll": "No Poll Held Indicator/Indicateur de bureau sans scrutin",
    "merge": "Merge With/Fusionné avec",
    "rejected": "Rejected Ballots for Polling Station/Bulletins rejetés du bureau",
    "electors": "Electors for Polling Station/Électeurs du bureau",
    "party": "Political Affiliation Name_English/Appartenance politique_Anglais",
    "votes": "Candidate Poll Votes Count/Votes du candidat pour le bureau",
}


def load_poll_results(zf):
    """Per riding: {base_poll_number: {name, votes{party}, electors, rejected}}.
    Station numbers are merged onto their numeric base (A/B splits, advance
    poll sub-stations '421-1'). S/R groups and numbers without a polling
    division polygon (e.g. 600-series) have no geography."""
    per_ed = {}
    no_geo_votes = 0
    for name in sorted(zf.namelist()):
        if not name.endswith(".csv"):
            continue
        m = re.search(r"(\d+)\.csv$", name)
        if not m:
            continue
        ed = int(m.group(1))
        polls = {}
        with zf.open(name) as fh:
            text = io.TextIOWrapper(fh, encoding="utf-8-sig")
            for row in csv.DictReader(text):
                if row[STATION_COLS["void"]].strip() == "Y":
                    continue
                if row[STATION_COLS["nopoll"]].strip() == "Y":
                    continue
                raw_num = row[STATION_COLS["num"]].strip()
                votes = int(row[STATION_COLS["votes"]] or 0)
                nm = re.match(r"^(\d+)", raw_num)
                if not nm:
                    no_geo_votes += votes
                    continue
                base = int(nm.group(1))
                poll = polls.get(base)
                if poll is None:
                    poll = polls[base] = {
                        "name": row[STATION_COLS["name"]].strip(),
                        "votes": {},
                        "electors": int(row[STATION_COLS["electors"]] or 0),
                        "rejected": int(row[STATION_COLS["rejected"]] or 0),
                    }
                party = row[STATION_COLS["party"]].strip()
                if votes:
                    poll["votes"][party] = poll["votes"].get(party, 0) + votes
        per_ed[ed] = polls
    return per_ed, no_geo_votes


# --------------------------------------------------------------------------
# geometry
# --------------------------------------------------------------------------

def load_components(work, subdir, zip_stem, tol):
    """Returns {(key...): [polygons]} grouping shapefile records by DBF fields."""
    base_shp = os.path.join(work, subdir, zip_stem)
    records = list(read_shp(base_shp + ".shp"))
    dbf = read_dbf(base_shp + ".dbf")
    if len(dbf) != len(records):
        warn(f"{zip_stem}: dbf has {len(dbf)} rows but shp has {len(records)}")
    return records, dbf


def load_fed_eds(work):
    records, dbf = load_components(work, "fed", "FED_CA_2021_EN", ED_TOLERANCE)
    out = {}
    for (shape_type, parts, points), rec in zip(records, dbf):
        if shape_type == 0:
            continue
        ed = rec["FED_NUM"]
        polys = assemble_polygons(rings_of_record(parts, points))
        polys = simplify_polys(polys, ED_TOLERANCE)
        if polys:
            out.setdefault(ed, []).extend(polys)
    return out


def load_poll_divs(work):
    records, dbf = load_components(work, "pd", "PD_CA_2021_EN", POLL_TOLERANCE)
    out = {}
    for (shape_type, parts, points), rec in zip(records, dbf):
        if shape_type == 0:
            continue
        key = (rec["FED_NUM"], rec["PD_NUM"])
        polys = assemble_polygons(rings_of_record(parts, points))
        polys = simplify_polys(polys, POLL_TOLERANCE)
        if polys:
            out.setdefault(key, []).extend(polys)
    return out


# --------------------------------------------------------------------------
# main
# --------------------------------------------------------------------------

def main():
    work = os.environ.get("EC2021_WORK") or tempfile.mkdtemp(
        prefix="ec2021-", dir="/tmp/opencode" if os.path.isdir("/tmp/opencode") else None
    )
    os.makedirs(work, exist_ok=True)
    print(f"work dir: {work}")
    prepare_sources(work)

    zf = zipfile.ZipFile(os.path.join(work, "pollresults.zip"))
    suffixes = load_party_suffixes(zf)
    print(f"party suffixes: {len(suffixes)}")

    print("parsing results tables ...")
    t11 = load_table11(work)
    t12 = load_table12(work, suffixes)
    poll_results, no_geo_votes = load_poll_results(zf)
    print("reading shapefiles ...")
    fed_polys = load_fed_eds(work)
    pd_polys = load_poll_divs(work)
    pd_by_ed = {}
    for (ged, gnum) in pd_polys:
        pd_by_ed.setdefault(ged, []).append(gnum)

    os.makedirs(os.path.join(RAW, "polls"), exist_ok=True)
    for f in os.listdir(os.path.join(RAW, "polls")):
        os.remove(os.path.join(RAW, "polls", f))

    results = {}
    ridings_out = []
    seats = {}
    missing_geom = []
    missing_results = []
    poll_files = 0
    polls_without_geom = 0
    polls_without_results = 0
    votes_mapped = 0
    votes_unmapped = 0

    for ed in sorted(t11):
        summary = t11[ed]
        cands = t12.get(ed, [])
        if not cands:
            missing_results.append(ed)
            continue
        polys = fed_polys.get(ed)
        if not polys:
            missing_geom.append(ed)
            continue

        elected_name = None
        if summary["elected_raw"]:
            elected_name, _elected_party = parse_name(summary["elected_raw"], suffixes)

        winner = max(cands, key=lambda c: c["votes"])
        winner_party = winner["party"]
        top = [c for c in cands if c["votes"] == winner["votes"]]
        if len(top) > 1:
            warn(f"ED {ed}: tie at the top")
            winner_party = None
        else:
            seats[winner_party] = seats.get(winner_party, 0) + 1
        for c in cands:
            c["elected"] = bool(c is winner)
            if elected_name and c["name"] == elected_name:
                c["elected"] = True

        bbox = polys_bbox(polys)
        results[str(ed)] = {
            "name": summary["name"],
            "province": summary["province"],
            "electors": summary["electors"],
            "desks": summary["desks"],
            "valid": summary["valid"],
            "rejected": summary["rejected"],
            "turnout": summary["turnout"],
            "winner": winner_party,
            "winnerName": elected_name or winner["name"],
            "candidates": cands,
            "bbox": [round(v, 2) for v in bbox],
        }
        ridings_out.append({
            "ed": ed,
            "polys": [[
                [round(v - ORIGIN[0] if i % 2 == 0 else v - ORIGIN[1], 2) for i, v in enumerate(ring)]
                for ring in poly
            ] for poly in polys],
        })

        # ---- per-riding polling divisions
        polls = poll_results.get(ed, {})
        poll_out = []
        ed_bbox = None
        for base in sorted(polls):
            geo = pd_polys.get((ed, base))
            pinfo = polls[base]
            if not geo:
                polls_without_geom += 1
                votes_unmapped += sum(pinfo["votes"].values())
                continue
            votes_mapped += sum(pinfo["votes"].values())
            bb = polys_bbox(geo)
            if bb:
                if ed_bbox is None:
                    ed_bbox = list(bb)
                else:
                    ed_bbox = [min(ed_bbox[0], bb[0]), min(ed_bbox[1], bb[1]),
                               max(ed_bbox[2], bb[2]), max(ed_bbox[3], bb[3])]
            votes = pinfo["votes"]
            poll_winner = None
            if votes:
                best = max(votes.values())
                tops = [p for p, v in votes.items() if v == best]
                if len(tops) == 1:
                    poll_winner = tops[0]
            poll_out.append({
                "n": base, "name": pinfo["name"], "winner": poll_winner, "votes": votes,
                "electors": pinfo["electors"], "rejected": pinfo["rejected"], "polys": geo,
            })
        have = {p["n"] for p in poll_out}
        for gnum in pd_by_ed.get(ed, ()):
            if gnum in have:
                continue
            geo = pd_polys.get((ed, gnum))
            if not geo:
                polls_without_results += 1
                continue
            poll_out.append({"n": gnum, "name": "", "winner": None, "votes": {},
                             "electors": 0, "rejected": 0, "polys": geo})

        if ed_bbox is not None:
            cx, cy = round((ed_bbox[0] + ed_bbox[2]) / 2), round((ed_bbox[1] + ed_bbox[3]) / 2)
        else:
            cx, cy = ORIGIN
        doc = {
            "ed": ed,
            "name": summary["name"],
            "center": [cx - ORIGIN[0], cy - ORIGIN[1]],
            "polls": [{
                "n": p["n"], "name": p["name"], "winner": p["winner"], "votes": p["votes"],
                "electors": p["electors"], "rejected": p["rejected"],
                "polys": [[
                    [round(v - cx if i % 2 == 0 else v - cy, 2) for i, v in enumerate(ring)]
                    for ring in poly
                ] for poly in p["polys"]],
            } for p in poll_out],
        }
        with open(os.path.join(RAW, "polls", f"{ed}.json"), "w", encoding="utf-8") as fh:
            json.dump(doc, fh, separators=(",", ":"), ensure_ascii=False)
        poll_files += 1

    ridings_doc = {
        "projection": "Lambert Conformal Conic (Elections Canada 2021 files), meters, origin-relative",
        "origin": ORIGIN,
        "extent": EXTENT,
        "ridings": ridings_out,
    }
    with open(os.path.join(RAW, "ridings.json"), "w", encoding="utf-8") as fh:
        json.dump(ridings_doc, fh, separators=(",", ":"), ensure_ascii=False)

    results_doc = {
        "election": "44th General Election — September 20, 2021",
        "source": "Elections Canada — Official Voting Results (44gedata tables 11/12 + poll-by-poll)",
        "seats": seats,
        "ridings": results,
    }
    with open(os.path.join(RAW, "results.json"), "w", encoding="utf-8") as fh:
        json.dump(results_doc, fh, separators=(",", ":"), ensure_ascii=False)

    info = {
        "id": "2021",
        "title": "44th General Election — September 20, 2021",
        "short_title": "2021 General Election",
        "date": "2021-09-20",
        "source": results_doc["source"],
        "source_url": "https://www.elections.ca/",
    }
    with open(os.path.join(RAW, "info.json"), "w", encoding="utf-8") as fh:
        json.dump(info, fh, indent=2)

    total_valid = sum(r["valid"] for r in results.values())
    print()
    print(f"ridings: {len(results)}  seats: {seats}")
    print(f"valid ballots (table 11): {total_valid}  mapped poll votes: {votes_mapped}  unmapped poll votes: {votes_unmapped + no_geo_votes}")
    print(f"poll files: {poll_files}  polls without geometry: {polls_without_geom}  pd polygons without results: {polls_without_results}")
    if missing_geom:
        print(f"!! ridings missing geometry: {missing_geom}")
    if missing_results:
        print(f"!! ridings missing results: {missing_results}")
    print(f"warnings: {len(warnings)}")
    bad = [ed for ed, r in results.items() if r["valid"] and abs(sum(c["votes"] for c in r["candidates"]) - r["valid"]) > 2]
    print(f"ridings where candidate sum != valid: {len(bad)} {bad[:5]}")


if __name__ == "__main__":
    main()
