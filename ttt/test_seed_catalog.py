import json
import unittest
from copy import deepcopy
from pathlib import Path
from ttt.seed_catalog import load_verified_seed_posts, parse_verified_seed_posts

HERE=Path(__file__).resolve().parent

class SeedCatalogTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data=json.loads((HERE/"hondo_danger_seed.json").read_text(encoding="utf-8"))

    def test_unverified_are_not_visible_as_pins(self):
        self.assertEqual(len(self.data["places"]), 10)
        self.assertEqual(load_verified_seed_posts(HERE/"hondo_danger_seed.json"), [])

    def test_verified_becomes_immutable_style_record(self):
        x=deepcopy(self.data)
        first=x["places"][0]
        first["latitude"]=32.4523456
        first["longitude"]=130.1965432
        first["location_status"]="verified"
        first["verified_at"]="2026-11-19T09:00:00+09:00"
        result=parse_verified_seed_posts(x)
        self.assertEqual(len(result),1)
        post=result[0]
        self.assertTrue(post["system_seed"])
        self.assertEqual(post["id"],"seed:hondo-minami:nakayama")
        self.assertEqual(post["kind"],"danger")
        self.assertEqual(post["latitude"],32.4523456)
        self.assertEqual(post["longitude"],130.1965432)
        self.assertNotIn("friend_ids",post)

    def test_unverified_landmark_reference_never_turns_into_pin(self):
        x=deepcopy(self.data)
        p=x["places"][1]
        p["latitude"]=p["reference_coordinate"]["latitude"]
        p["longitude"]=p["reference_coordinate"]["longitude"]
        self.assertEqual(parse_verified_seed_posts(x),[])

    def test_bad_verified_coordinates_fail_closed(self):
        for lat,lon in [(0,0),(True,130.1),(32.45,float("nan")),(None,None),("32.45",130.19)]:
            with self.subTest(lat=lat,lon=lon):
                x=deepcopy(self.data)
                p=x["places"][0]
                p.update(location_status="verified",latitude=lat,longitude=lon,verified_at="2026-11-19T12:00:00+09:00")
                with self.assertRaises(ValueError):parse_verified_seed_posts(x)

    def test_duplicate_id_rejected(self):
        x=deepcopy(self.data)
        x["places"].append(deepcopy(x["places"][0]))
        with self.assertRaises(ValueError):parse_verified_seed_posts(x)

    def test_only_danger_can_be_published(self):
        x=deepcopy(self.data)
        x["places"][0].update(location_status="verified",latitude=32.45,longitude=130.19,
                             verified_at="2026-11-19",kind="safe")
        with self.assertRaises(ValueError):parse_verified_seed_posts(x)

    def test_no_mutation_of_input(self):
        x=deepcopy(self.data)
        snap=deepcopy(x)
        parse_verified_seed_posts(x)
        self.assertEqual(snap,x)

if __name__=='__main__':unittest.main()
