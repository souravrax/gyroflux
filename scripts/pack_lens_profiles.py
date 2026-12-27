#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Pack a curated subset of Gyroflow's official lens profile bundle for Gyroflux Web.

Reads ``resources/camera_presets/profiles.cbor.gz`` (gzip-compressed CBOR array of
``[filename, profile]`` pairs, matching ``src/core/lens_profile_database.rs`` and
``src/core/lens_profile.rs``) and writes ``web/public/lens_profiles.json``.

Pure Python 3 stdlib -- no pip dependencies (includes a small CBOR decoder).
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import re
import struct
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_INPUT = ROOT / "resources" / "camera_presets" / "profiles.cbor.gz"
DEFAULT_OUTPUT = ROOT / "web" / "public" / "lens_profiles.json"

MAX_OUTPUT_BYTES = 1_450_000


# ---------------------------------------------------------------------------
# Minimal self-contained CBOR decoder (RFC 8949) for the Gyroflow DB bundle.
# ---------------------------------------------------------------------------
class CborDecoder:
    def __init__(self, data: bytes) -> None:
        self.data = data
        self.pos = 0

    def _read(self, n: int) -> bytes:
        end = self.pos + n
        if end > len(self.data):
            raise ValueError("unexpected end of CBOR data")
        chunk = self.data[self.pos:end]
        self.pos = end
        return chunk

    def _uint(self, ai: int) -> int:
        if ai < 24:
            return ai
        if ai == 24:
            return self._read(1)[0]
        if ai == 25:
            return struct.unpack(">H", self._read(2))[0]
        if ai == 26:
            return struct.unpack(">I", self._read(4))[0]
        if ai == 27:
            return struct.unpack(">Q", self._read(8))[0]
        raise ValueError(f"invalid CBOR additional info {ai}")

    def _indefinite(self) -> list[Any]:
        out: list[Any] = []
        while self.data[self.pos] != 0xFF:
            out.append(self.decode())
        self.pos += 1
        return out

    def _indefinite_map(self) -> dict[Any, Any]:
        out: dict[Any, Any] = {}
        while self.data[self.pos] != 0xFF:
            key = self.decode()
            out[key] = self.decode()
        self.pos += 1
        return out

    def decode(self) -> Any:
        ib = self._read(1)[0]
        major, ai = ib >> 5, ib & 0x1F

        if major == 0:
            return self._uint(ai)
        if major == 1:
            return -1 - self._uint(ai)
        if major == 2:
            if ai == 31:
                return b"".join(self._indefinite())
            return self._read(self._uint(ai))
        if major == 3:
            if ai == 31:
                return "".join(self._indefinite())
            return self._read(self._uint(ai)).decode("utf-8")
        if major == 4:
            if ai == 31:
                return self._indefinite()
            return [self.decode() for _ in range(self._uint(ai))]
        if major == 5:
            if ai == 31:
                return self._indefinite_map()
            out: dict[Any, Any] = {}
            for _ in range(self._uint(ai)):
                key = self.decode()
                out[key] = self.decode()
            return out
        if major == 6:
            self._uint(ai)  # tag; content follows
            return self.decode()
        if major == 7:
            if ai == 20:
                return False
            if ai == 21:
                return True
            if ai in (22, 23):
                return None
            if ai == 25:
                return struct.unpack(">e", self._read(2))[0]
            if ai == 26:
                return struct.unpack(">f", self._read(4))[0]
            if ai == 27:
                return struct.unpack(">d", self._read(8))[0]
            raise ValueError(f"unsupported CBOR simple value {ai}")
        raise ValueError(f"invalid CBOR major type {major}")


def load_profiles_db(path: Path) -> list[tuple[str, dict[str, Any]]]:
    raw = gzip.decompress(path.read_bytes())
    decoder = CborDecoder(raw)
    top = decoder.decode()
    if not isinstance(top, list):
        raise ValueError("expected CBOR top-level array of [key, value] pairs")
    entries: list[tuple[str, dict[str, Any]]] = []
    for item in top:
        if not isinstance(item, list) or len(item) != 2:
            continue
        key, value = item
        if not isinstance(key, str) or not isinstance(value, dict):
            continue
        if key == "__version" or key.startswith("__"):
            continue
        entries.append((key, value))
    return entries


# ---------------------------------------------------------------------------
# Helpers mirroring src/core/lens_profile.rs (aspect ratio / size / naming).
# ---------------------------------------------------------------------------
_RATIOS = [
    (1.0, "1:1"),
    (3.0 / 2.0, "3:2"),
    (2.0 / 3.0, "2:3"),
    (4.0 / 3.0, "4:3"),
    (3.0 / 4.0, "3:4"),
    (8.0 / 7.0, "8:7"),
    (7.0 / 8.0, "7:8"),
    (16.0 / 9.0, "16:9"),
    (9.0 / 16.0, "9:16"),
]


def aspect_ratio(profile: dict[str, Any]) -> str:
    dim = profile.get("calib_dimension") or {}
    w, h = int(dim.get("w") or 0), int(dim.get("h") or 0)
    if w <= 0 or h <= 0:
        return ""
    ratio = w / h
    best = min(_RATIOS, key=lambda r: abs(r[0] - ratio))
    if abs(best[0] - ratio) < 0.05:
        return best[1]
    g = math.gcd(w, h)
    r1, r2 = w // g, h // g
    if r1 >= 20 or r2 >= 20:
        return f"{ratio:.2f}:1"
    return f"{r1}:{r2}"


def size_label(profile: dict[str, Any]) -> str:
    dim = profile.get("calib_dimension") or {}
    w, h = int(dim.get("w") or 0), int(dim.get("h") or 0)
    if w >= 8000:
        return "8K"
    if w >= 6000:
        return "6K"
    if w >= 5000:
        return "5K"
    if w > 4000:
        return "4K DCI"
    if w >= 3840:
        return "4K"
    if w >= 2700:
        return "2.7K"
    if w >= 2500:
        return "2.5K"
    if w >= 2000:
        return "2K"
    if w == 1920 and h == 1440:
        return "1440p"
    if w >= 1920:
        return "1080p"
    if w >= 1280:
        return "720p"
    if w >= 640:
        return "480p"
    return ""


def norm_text(value: Any) -> str:
    if value is None:
        return ""
    return re.sub(r"\s+", " ", str(value)).strip()


def norm_key(value: Any) -> str:
    return norm_text(value).lower()


def fmt_fps(fps: Any) -> str:
    if not isinstance(fps, (int, float)) or not math.isfinite(fps) or fps <= 0:
        return ""
    rounded = round(float(fps))
    if abs(fps - rounded) < 0.015:
        return f"{rounded}fps"
    return f"{float(fps):.2f}fps".replace(".00fps", "fps")


_BAD_SETTINGS = {"", ",", "() / 30"}


def clean_setting(value: Any) -> str:
    text = norm_text(value)
    if text.lower() in _BAD_SETTINGS:
        return ""
    # Drop raw filename-ish noise or punctuation-only settings.
    if text in {";", "/", "//", "_", "-"}:
        return ""
    return text


def display_name(profile: dict[str, Any]) -> str:
    brand = norm_text(profile.get("camera_brand"))
    model = norm_text(profile.get("camera_model"))
    heading = " ".join(p for p in (brand, model) if p) or norm_text(profile.get("name"))

    lens = norm_text(profile.get("lens_model"))
    setting = clean_setting(profile.get("camera_setting"))
    note = norm_text(profile.get("note"))
    size = size_label(profile)
    aspect = aspect_ratio(profile)
    fps = fmt_fps(profile.get("fps"))

    # Avoid repeating the model name inside the lens/setting; tidy DJI-style fragments.
    descriptor_parts: list[str] = []
    model_key = norm_key(model)
    for candidate in (lens, setting, note):
        if not candidate:
            continue
        if norm_key(candidate) == model_key or norm_key(candidate) in {norm_key(p) for p in descriptor_parts}:
            continue
        descriptor_parts.append(candidate)
    if size or aspect:
        descriptor_parts.append(" ".join(p for p in (size, aspect) if p))
    if fps:
        descriptor_parts.append(fps)

    descriptor = " · ".join(descriptor_parts)
    return f"{heading} — {descriptor}" if descriptor else heading


def _profile_context(key: str, profile: dict[str, Any]) -> str:
    parts = [
        key,
        profile.get("camera_brand"),
        profile.get("camera_model"),
        profile.get("lens_model"),
        profile.get("camera_setting"),
        profile.get("note"),
    ]
    return " ".join(norm_text(p) for p in parts if p).lower()


def _model_norm(profile: dict[str, Any]) -> str:
    return re.sub(r"[^a-z0-9]+", "", norm_key(profile.get("camera_model")))


def _dims(profile: dict[str, Any]) -> tuple[int, int]:
    dim = profile.get("calib_dimension") or {}
    return int(dim.get("w") or 0), int(dim.get("h") or 0)


def _fps_value(profile: dict[str, Any]) -> float:
    fps = profile.get("fps")
    return float(fps) if isinstance(fps, (int, float)) and math.isfinite(fps) else 0.0


def _is_official(profile: dict[str, Any]) -> bool:
    return profile.get("official") is True


def _key_noise_penalty(key: str) -> int:
    penalty = 0
    if "(" in key:
        penalty += 2
    if " - " in key:
        penalty += 2
    if re.search(r"\(\d+\)", key):
        penalty += 2
    return penalty


def _base_score(key: str, profile: dict[str, Any]) -> float:
    w, h = _dims(profile)
    score = 0.0
    if _is_official(profile):
        score += 100
    if profile.get("identifier"):
        score += 12
    if aspect_ratio(profile) == "16:9":
        score += 8
    if w >= 3840:
        score += 8
    elif w >= 2704:
        score += 5
    elif w >= 1920:
        score += 3
    if profile.get("lens_model"):
        score += 2
    fps = _fps_value(profile)
    if any(abs(fps - target) < 0.2 for target in (59.94, 60.0, 50.0, 30.0, 29.97, 25.0, 24.0, 23.976)):
        score += 3
    score -= _key_noise_penalty(key)
    return score


def _dedupe_signature(profile: dict[str, Any], include_lens: bool = True) -> tuple[Any, ...]:
    w, h = _dims(profile)
    fps = _fps_value(profile)
    parts: list[Any] = [
        _model_norm(profile),
        aspect_ratio(profile),
        w,
        h,
        round(fps, 2),
    ]
    if include_lens:
        parts.append(norm_key(profile.get("lens_model")))
    return tuple(parts)


def _pick_ranked(
    candidates: list[tuple[str, dict[str, Any]]],
    *,
    limit: int,
    include_lens_in_signature: bool = True,
    score_fn: Any = None,
) -> list[tuple[str, dict[str, Any]]]:
    if score_fn is None:
        score_fn = _base_score
    ordered = sorted(
        candidates,
        key=lambda kv: (-score_fn(kv[0], kv[1]), kv[0].lower()),
    )
    picked: list[tuple[str, dict[str, Any]]] = []
    seen: set[tuple[Any, ...]] = set()
    for key, profile in ordered:
        sig = _dedupe_signature(profile, include_lens=include_lens_in_signature)
        if sig in seen:
            continue
        seen.add(sig)
        picked.append((key, profile))
        if len(picked) >= limit:
            break
    return picked


def select_profiles(
    entries: list[tuple[str, dict[str, Any]]],
) -> list[tuple[str, dict[str, Any]]]:
    selected: list[tuple[str, dict[str, Any]]] = []
    used_keys: set[str] = set()

    def add_many(items: list[tuple[str, dict[str, Any]]]) -> None:
        for key, profile in items:
            if key in used_keys:
                continue
            used_keys.add(key)
            selected.append((key, profile))

    # 1. DJI -- mandatory O4/O4 Lite/Avata/Action 3/Pocket 3 (+ Action 6).
    dji = [(k, v) for k, v in entries if norm_text(v.get("camera_brand")) == "DJI"]
    dji_mandatory: list[tuple[str, dict[str, Any]]] = []
    dji_extras_pool: list[tuple[str, dict[str, Any]]] = []
    for key, profile in dji:
        ctx = _profile_context(key, profile)
        model = _model_norm(profile)
        is_mandatory = (
            "o4" in ctx
            or "avata" in ctx
            or ("action3" in model)
            or ("pocket3" in model)
            or ("osmopocket3" in model)
        )
        if is_mandatory:
            dji_mandatory.append((key, profile))
        else:
            dji_extras_pool.append((key, profile))

    # De-duplicate mandatory DJI entries only by exact key (keep every variant).
    dji_mandatory.sort(key=lambda kv: (display_name(kv[1]).lower(), kv[0].lower()))
    add_many(dji_mandatory)

    # Popular DJI FPV / Air Unit + original Osmo Action / Pocket extras.
    dji_fpv_pool = [
        (k, v)
        for k, v in dji_extras_pool
        if any(tok in _profile_context(k, v) for tok in ("air unit", "fpv", "vista"))
    ]
    dji_action_pool = [
        (k, v)
        for k, v in dji_extras_pool
        if any(tok in _profile_context(k, v) for tok in ("osmo action", "action 1", "action_1", "pocket"))
        and not any(tok in _profile_context(k, v) for tok in ("mavic", "mini", "air 2", "phantom"))
    ]
    add_many(_pick_ranked(dji_fpv_pool, limit=12, include_lens_in_signature=True))
    add_many(_pick_ranked(dji_action_pool, limit=16, include_lens_in_signature=True))

    # 2. GoPro HERO 9/10/11/12/13 (Wide, Linear, Max Wide, 16:9, 8:7, 4:3).
    hero_re = re.compile(r"hero\s*(9|10|11|12|13)(?!\d)")
    gopro_pool: list[tuple[str, dict[str, Any]]] = []
    for key, profile in entries:
        if norm_text(profile.get("camera_brand")) != "GoPro":
            continue
        model = norm_text(profile.get("camera_model")).lower()
        if hero_re.search(model):
            gopro_pool.append((key, profile))
    add_many(_pick_ranked(gopro_pool, limit=57, include_lens_in_signature=True))

    # 3. Insta360 GO 3S / GO 2 / Ace Pro / Ace / ONE RS (+ official ONE R).
    insta = [(k, v) for k, v in entries if norm_text(v.get("camera_brand")) == "Insta360"]
    insta_pools: dict[str, list[tuple[str, dict[str, Any]]]] = {}
    for key, profile in insta:
        model = _model_norm(profile)
        pool: str | None = None
        if "oners" in model or "oners1inch" in model:
            pool = "oners"
        elif model in {"oners", "oners1inch360edition"} or "oners" in model:
            pool = "oners"
        elif "acepro" in model:
            pool = "ace_pro"
        elif model == "ace":
            pool = "ace"
        elif "go3s" in model or "go3" in model:
            pool = "go3s"
        elif "go2" in model:
            pool = "go2"
        elif model == "go":
            pool = "go"
        if pool:
            insta_pools.setdefault(pool, []).append((key, profile))
        elif "oner" in model and _is_official(profile):
            insta_pools.setdefault("oner_official", []).append((key, profile))

    for pool_name, cap in (("oners", 42), ("ace_pro", 4), ("ace", 2), ("go3s", 2), ("go2", 16), ("go", 6), ("oner_official", 8)):
        add_many(_pick_ranked(insta_pools.get(pool_name, []), limit=cap, include_lens_in_signature=True))

    # 4. Sony FX3 / FX30 / A7S III / ZV-E1 -- top 12 unique lenses per model.
    sony_models = {"fx3", "fx30", "a7siii", "zve1"}
    sony_pools: dict[str, list[tuple[str, dict[str, Any]]]] = {}
    for key, profile in entries:
        if norm_text(profile.get("camera_brand")) != "Sony":
            continue
        model = _model_norm(profile)
        if model in sony_models:
            sony_pools.setdefault(model, []).append((key, profile))

    def sony_score(key: str, profile: dict[str, Any]) -> float:
        score = _base_score(key, profile)
        w, h = _dims(profile)
        if w == 3840 and h == 2160:
            score += 25
        if aspect_ratio(profile) == "16:9":
            score += 12
        if not norm_text(profile.get("lens_model")):
            score -= 5
        fps = _fps_value(profile)
        if any(abs(fps - t) < 0.05 for t in (23.976, 24.0)):
            score += 6
        if any(abs(fps - t) < 0.1 for t in (59.94, 60.0)):
            score += 6
        if any(abs(fps - t) < 0.1 for t in (29.97, 25.0, 50.0)):
            score += 3
        if re.search(r"(anamorphic|anamorph|1\.33|1\.55|1\.8x|2x)", key.lower()):
            score -= 4
        return score

    for model in ("fx3", "fx30", "a7siii", "zve1"):
        add_many(
            _pick_ranked(
                sony_pools.get(model, []),
                limit=12,
                include_lens_in_signature=True,
                score_fn=sony_score,
            )
        )

    # 5. FPV: Caddx, Walksnail, RunCam / Runcam.
    for brand, cap in (("Caddx", 24), ("Walksnail", 21), ("RunCam", 21), ("Runcam", 6)):
        pool = [(k, v) for k, v in entries if norm_text(v.get("camera_brand")) == brand]
        add_many(_pick_ranked(pool, limit=cap, include_lens_in_signature=True))

    return selected


def build_output(entries: list[tuple[str, dict[str, Any]]]) -> list[dict[str, Any]]:
    selected = select_profiles(entries)
    # Sort so DJI is first, then other primary brands, then FPV brands, alphabetically inside each.
    brand_rank = {
        "DJI": 0,
        "GoPro": 1,
        "Insta360": 2,
        "Sony": 3,
        "Caddx": 4,
        "Walksnail": 4,
        "RunCam": 4,
        "Runcam": 4,
    }
    selected.sort(
        key=lambda kv: (
            brand_rank.get(norm_text(kv[1].get("camera_brand")), 9),
            display_name(kv[1]).lower(),
            kv[0].lower(),
        )
    )

    output: list[dict[str, Any]] = []
    seen_identifiers: set[str] = set()
    seen_names: set[str] = set()

    for key, profile in selected:
        raw_identifier = norm_text(profile.get("identifier"))
        identifier = raw_identifier or key
        if identifier in seen_identifiers:
            # Some entries share an explicit identifier; fall back to the CBOR filename key.
            if key in seen_identifiers:
                continue
            identifier = key
            if identifier in seen_identifiers:
                continue
        seen_identifiers.add(identifier)

        name = display_name(profile)
        if name in seen_names:
            author = norm_text(profile.get("calibrated_by"))
            suffix = f" ({author})" if author else ""
            candidate = f"{name}{suffix}"
            n = 2
            while candidate in seen_names:
                candidate = f"{name}{suffix} #{n}"
                n += 1
            name = candidate
        seen_names.add(name)

        output.append(
            {
                "identifier": identifier,
                "displayName": name,
                "cameraBrand": norm_text(profile.get("camera_brand")),
                "cameraModel": norm_text(profile.get("camera_model")),
                "lensModel": norm_text(profile.get("lens_model")),
                "aspectRatio": aspect_ratio(profile),
                "isOfficial": _is_official(profile),
                "profile": profile,
            }
        )

    return output


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, default=DEFAULT_INPUT, help="path to profiles.cbor.gz")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help="path to output JSON")
    args = parser.parse_args()

    entries = load_profiles_db(args.input)
    output = build_output(entries)

    payload = json.dumps(output, ensure_ascii=False, separators=(",", ":"))
    data = payload.encode("utf-8")
    if len(data) > MAX_OUTPUT_BYTES:
        raise SystemExit(f"output too large: {len(data)} bytes > {MAX_OUTPUT_BYTES}")
    if len(output) < 100:
        raise SystemExit(f"too few profiles selected: {len(output)}")

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_bytes(data)

    gz = gzip.compress(data, compresslevel=9)
    o4_count = sum(
        1
        for item in output
        if "o4" in item["displayName"].lower() or "o4" in item["identifier"].lower()
    )
    from collections import Counter

    brands = Counter(item["cameraBrand"] for item in output)
    print(f"Source entries: {len(entries)}")
    print(f"Selected profiles: {len(output)} (DJI O4 matches: {o4_count})")
    print(f"By brand: {dict(brands)}")
    print(f"Output: {args.output} ({len(data):,} bytes JSON, {len(gz):,} bytes gzipped)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
