"""本渡南地区の初期危険ピン。

ユーザー/友達の投稿とは別の読み取り専用データ。現在地と混同しない。
このモジュールはネットワーク照会・DB変更を行わず、検証済み座標のみ扱う。
"""
import json
import math
from pathlib import Path

LAT_MIN, LAT_MAX = 32.38, 32.52
LON_MIN, LON_MAX = 130.10, 130.29
CATALOG = "hondo_danger_seed.json"


def _real_in_range(value, low, high):
    # bool は数値のサブクラスだが、座標としては不正。
    return (type(value) in (int, float)
            and math.isfinite(value) and low <= value <= high)


def parse_verified_seed_posts(payload):
    """Review tool で確認済みにした項目だけ、旧 API と互換のある投稿形式にする。"""
    if not isinstance(payload, dict) or payload.get("dataset") != "hondo-minami-danger":
        raise ValueError("防災マップのデータ形式が違います")
    source_places = payload.get("places")
    if not isinstance(source_places, list) or len(source_places) > 200:
        raise ValueError("places は200件以下のリストである必要があります")
    posts=[]
    ids=set()
    for p in source_places:
        if not isinstance(p, dict):
            raise ValueError("地点の形式が不正です")
        pid=p.get("id")
        if not isinstance(pid,str) or not pid.isascii() or not pid or not all(c.isalnum() or c in '-_' for c in pid):
            raise ValueError("地点 ID が不正です")
        if pid in ids:
            raise ValueError("地点 ID が重複しています: "+pid)
        ids.add(pid)
        # 位置未確認の候補は初期ピンに表示しない。
        if p.get("location_status") != "verified":
            continue
        lat,lon=p.get("latitude"),p.get("longitude")
        if not (_real_in_range(lat,LAT_MIN,LAT_MAX) and _real_in_range(lon,LON_MIN,LON_MAX)):
            raise ValueError("確認済み位置の座標が本渡地区内ではありません: "+pid)
        verified_at=p.get("verified_at")
        if not isinstance(verified_at,str) or len(verified_at.strip()) < 10:
            raise ValueError("位置確認日時がありません: "+pid)
        name=p.get("name")
        description=p.get("description")
        if not isinstance(name,str) or not 1 <= len(name.strip()) <= 120:
            raise ValueError("地点名が不正です: "+pid)
        if not isinstance(description,str) or not 1 <= len(description.strip()) <= 1000:
            raise ValueError("注意事項が不正です: "+pid)
        if p.get("kind") != "danger":
            raise ValueError("初期データには危険箇所のみ登録します: "+pid)
        note=str(p.get("review_note") or "").strip()
        if len(note)>500:
            raise ValueError("確認メモが長すぎます: "+pid)
        posts.append({
            "id":"seed:hondo-minami:"+pid,
            "author_id":"__local_map_read_only__",
            "author":"本渡南地区安全確認マップ（2026年制作）",
            "kind":"danger", "place_type":"danger", "category":"road",
            "place_name":name.strip(), "image":"",
            "text":description.strip() + " 【本渡南地区安全確認マップ／現地の状況は変わることがあります】",
            "latitude":lat,"longitude":lon,
            "location_label":"熊本県天草市（交差点位置を地図で照合済み）",
            "created_at":"2026-10-29T00:00:00+00:00",
            "system_seed":True, "seed_source":"hondo-minami-2026",
            "seed_verified_at":verified_at, "seed_review_note":note,
        })
    return posts


def load_verified_seed_posts(path=None):
    p=Path(path) if path else Path(__file__).with_name(CATALOG)
    data=json.loads(p.read_text(encoding="utf-8"))
    return parse_verified_seed_posts(data)


# =========================================================
# こども110番の家：確認済みの協力先だけ公開する独立カタログ
# =========================================================
CHILD110_CATALOG = "hondo_child110_seed.json"
CHILD110_VERIFICATION_METHODS = {
    "school_list", "association_list", "official_public_map", "onsite_with_consent"
}
CHILD110_PERMISSION_BASES = {"official_public_map", "operator_consent"}


def parse_verified_child110_posts(payload):
    """指定・正確な入口位置・公開同意の3点がそろった協力先のみ返す。

    こども110番の家であると確認できない一般店舗/民家を決して種別変換しない。
    """
    if not isinstance(payload, dict) or payload.get("dataset") != "hondo-minami-child110":
        raise ValueError("子ども110番の初期データ形式が違います")
    places = payload.get("places")
    if not isinstance(places, list) or len(places) > 200:
        raise ValueError("子ども110番のplacesは200件以下のリストにしてください")
    posts = []
    ids = set()
    points = set()
    for p in places:
        if not isinstance(p, dict):
            raise ValueError("子ども110番の登録データが不正です")
        pid = p.get("id")
        if not isinstance(pid, str) or not pid.isascii() or not 1 <= len(pid) <= 64 or not all(c.isalnum() or c in '-_' for c in pid):
            raise ValueError("子ども110番の地点IDが不正です")
        if pid in ids:
            raise ValueError("子ども110番の地点IDが重複しています: "+pid)
        ids.add(pid)
        # 未確認・取り消し済み・公開許可のない地点は、地図/APIに出さない。
        if p.get("location_status") != "verified":
            continue
        if p.get("designation_verified") is not True or p.get("public_display_approved") is not True:
            # 要件不足を「公開済み」と偽って通さず、安全側に倒す。
            raise ValueError("子ども110番の指定・公開同意が未確認です: "+pid)
        lat, lon = p.get("latitude"), p.get("longitude")
        if not (_real_in_range(lat, LAT_MIN, LAT_MAX) and _real_in_range(lon, LON_MIN, LON_MAX)):
            raise ValueError("子ども110番の座標が本渡地区内ではありません: "+pid)
        if (round(lat, 6), round(lon, 6)) in points:
            raise ValueError("子ども110番の入口の座標が重複しています: "+pid)
        points.add((round(lat, 6), round(lon, 6)))
        method = p.get("verification_method")
        basis = p.get("permission_basis")
        if method not in CHILD110_VERIFICATION_METHODS or basis not in CHILD110_PERMISSION_BASES:
            raise ValueError("指定の確認方法または公開許可の根拠が不正です: "+pid)
        if basis == "official_public_map" and method != "official_public_map":
            raise ValueError("一般の現地写真だけでは公式公開マップによる許可を代替できません: "+pid)
        if method == "onsite_with_consent" and basis != "operator_consent":
            raise ValueError("現地確認だけで公開するには協力者の同意が必要です: "+pid)
        verified_at = p.get("verified_at")
        if not isinstance(verified_at, str) or len(verified_at.strip()) < 10:
            raise ValueError("子ども110番の確認日がありません: "+pid)
        reference = p.get("source_reference")
        permission_reference = p.get("permission_reference")
        if not isinstance(reference, str) or not 4 <= len(reference.strip()) <= 500:
            raise ValueError("子ども110番の指定を確認した根拠がありません: "+pid)
        if not isinstance(permission_reference, str) or not 4 <= len(permission_reference.strip()) <= 500:
            raise ValueError("子ども110番の公開許可の根拠がありません: "+pid)
        name = p.get("name")
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 120:
            raise ValueError("子ども110番の表示名が不正です: "+pid)
        site_type = p.get("type", "store")
        if site_type not in {"store", "home", "other"}:
            raise ValueError("子ども110番の施設種別が不正です: "+pid)
        # 個人宅は公式マップに載っていても、アプリへの位置公開には個別同意が必要。
        if site_type == "home" and basis != "operator_consent":
            raise ValueError("個人宅の地図掲載には本人の公開同意が必要です: "+pid)
        public_name = "子ども110番の家（地域の協力先）" if site_type == "home" else name.strip()
        # 名前/説明以外のメモ、個人情報、連絡先、写真、許可書はAPIへ出さない。
        posts.append({
            "id": "seed:hondo-minami-child110:"+pid,
            "author_id": "__local_map_read_only__",
            "author": "本渡南地区・協力先確認済み",
            "kind": "help", "place_type": "help", "category": "child110",
            "place_name": public_name, "image": "",
            "text": "子ども110番の家。困ったときは助けを求められる場所です。"
                    "【対応できる時間は保証されません。緊急時は110番通報も検討してください】",
            "latitude": lat, "longitude": lon,
            "location_label": "熊本県天草市（確認済みの協力先）",
            "created_at": "2026-11-19T00:00:00+00:00",
            "system_seed": True, "seed_source": "hondo-minami-child110",
            "seed_verified_at": verified_at,
        })
    return posts


def load_verified_child110_posts(path=None):
    p = Path(path) if path else Path(__file__).with_name(CHILD110_CATALOG)
    data = json.loads(p.read_text(encoding="utf-8"))
    return parse_verified_child110_posts(data)


# User-supplied public places: validate the complete batch before exposing it.
INITIAL_CATALOG = "hondo_initial_places.json"
INITIAL_PREFIX = "seed:hondo-user-20261130:"
INITIAL_BATCHES = {
    INITIAL_PREFIX: ("2026-11-30T00:00:00+09:00", "user-provided-20261130"),
    "seed:hondo-user-20261213:": ("2026-12-13T00:00:00+09:00", "user-provided-20261213"),
}
# Old, unverified map candidates that are now represented in the canonical catalog.
# Explicit IDs rather than proximity: adjacent, distinct intersections remain distinct.
LEGACY_DANGER_ALIASES = {
    "nakayama": "20261213:nakayama", "sato": "20261213:sato",
    "amako": "20261213:amako", "fiveway": "20261213:mutsumi-fiveway",
    "ntt": "20261213:ntt", "minato": "20261130:minato",
    "ezaki": "20261130:ezaki", "suzuki": "20261130:suzuki",
    "jumanzan": "20261130:juban-cross", "seven": "20261130:seven",
}


def exclude_duplicate_legacy_danger(legacy, canonical):
    """Prefer the operator-supplied catalog; do not alter any saved user posts.

    An alias is suppressed only while its canonical entry exists. Exact coordinates
    at 6 decimal places are also suppressed for danger/danger matches.
    """
    canonical_ids = {p["id"] for p in canonical if p["kind"] == "danger"}
    canonical_points = {(round(p["latitude"], 6), round(p["longitude"], 6))
                        for p in canonical if p["kind"] == "danger"}
    blocked = {"seed:hondo-minami:" + k for k, v in LEGACY_DANGER_ALIASES.items()
               if "seed:hondo-user-" + v in canonical_ids}
    return [p for p in legacy if p["id"] not in blocked
            and (round(p["latitude"], 6), round(p["longitude"], 6)) not in canonical_points]

INITIAL_CATEGORIES = {
    "help": {"police", "school", "shelter", "store", "public", "trusted", "other"},
    "danger": {"road", "flood", "river", "cliff", "dark", "traffic", "damage", "other"},
}


def parse_initial_places(payload):
    if not isinstance(payload, list) or not 1 <= len(payload) <= 200:
        raise ValueError("初期地点は1〜200件のリストにしてください")
    result, ids, points = [], set(), set()
    for p in payload:
        if not isinstance(p, dict):
            raise ValueError("初期地点の形式が不正です")
        pid = p.get("id")
        prefix = next((prefix for prefix in INITIAL_BATCHES
                       if isinstance(pid, str) and pid.startswith(prefix)), None)
        if prefix is None:
            raise ValueError("初期地点IDが不正です")
        created_at, seed_source = INITIAL_BATCHES[prefix]
        suffix = pid[len(prefix):]
        if not 1 <= len(suffix) <= 64 or not suffix.isascii() or not all(c.isalnum() or c in "-_" for c in suffix) or pid in ids:
            raise ValueError("初期地点IDが不正または重複しています")
        ids.add(pid)
        kind, category = p.get("kind"), p.get("category")
        if not isinstance(kind, str) or not isinstance(category, str) or kind not in INITIAL_CATEGORIES or category not in INITIAL_CATEGORIES[kind] or p.get("place_type") != kind:
            raise ValueError("初期地点の分類が不正です")
        lat, lon = p.get("latitude"), p.get("longitude")
        if not (_real_in_range(lat, LAT_MIN, LAT_MAX) and _real_in_range(lon, LON_MIN, LON_MAX)):
            raise ValueError("初期地点の座標が不正です")
        point = (round(lat, 6), round(lon, 6))
        if point in points:
            raise ValueError("初期地点の座標が重複しています")
        points.add(point)
        name, description = p.get("place_name"), p.get("text")
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 120 or not isinstance(description, str) or not 1 <= len(description.strip()) <= 1000:
            raise ValueError("初期地点名または説明文が不正です")
        # Do not trust arbitrary author, image, status or metadata from the JSON.
        result.append({
            "id": pid, "author_id": "__local_map_read_only__",
            "author": "まいにち防災・地域の初期記録", "kind": kind,
            "place_type": kind, "category": category, "place_name": name,
            "image": "", "text": description, "latitude": lat, "longitude": lon,
            "location_label": "熊本県天草市（提供された位置情報）",
            "created_at": created_at,
            "system_seed": True, "seed_source": seed_source,
        })
    return result


def load_initial_places(path=None):
    p = Path(path) if path else Path(__file__).with_name(INITIAL_CATALOG)
    return parse_initial_places(json.loads(p.read_text(encoding="utf-8")))


def load_catalog_safely(loader, path, logger):
    """A broken optional catalog must not prevent account/weather APIs from starting."""
    try:
        return loader(path), True
    except (OSError, ValueError, UnicodeError, TypeError, OverflowError):
        logger.exception("初期地点カタログの読み込みを停止しました: %s", Path(path).name)
        return [], False
