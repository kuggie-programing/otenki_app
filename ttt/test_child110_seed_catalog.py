import json
import unittest
from copy import deepcopy
from pathlib import Path
from ttt.seed_catalog import load_verified_child110_posts, parse_verified_child110_posts

HERE = Path(__file__).resolve().parent

class Child110SeedCatalogTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.empty = json.loads((HERE/'hondo_child110_seed.json').read_text(encoding='utf-8'))

    def sample(self):
        data = deepcopy(self.empty)
        data['places'] = [{
            'id':'test-shop-1', 'name':'テスト協力店（実在しない）', 'type':'store',
            'location_status':'verified', 'latitude':32.453217, 'longitude':130.197892,
            'designation_verified':True, 'public_display_approved':True,
            'verification_method':'school_list', 'permission_basis':'operator_consent',
            'source_reference':'校区の最新登録台帳と店頭の看板で確認',
            'permission_reference':'協力店舗の公開同意（テスト用）',
            'verified_at':'2026-11-19T18:00:00+09:00',
            'private_phone':'絶対にAPIへ出さない',
            'review_note':'管理者専用のメモ（API非公開）',
        }]
        data['record_count'] = 1
        return data

    def test_default_empty_no_fake_sites(self):
        self.assertEqual(load_verified_child110_posts(HERE/'hondo_child110_seed.json'), [])

    def test_verified_child110_api_compatible(self):
        x = self.sample()
        result = parse_verified_child110_posts(x)
        self.assertEqual(len(result),1)
        post = result[0]
        self.assertEqual(post['kind'],'help')
        self.assertEqual(post['category'],'child110')
        self.assertEqual(post['id'],'seed:hondo-minami-child110:test-shop-1')
        self.assertTrue(post['system_seed'])
        self.assertEqual(post['latitude'],32.453217)
        self.assertNotIn('private_phone',post)
        self.assertNotIn('review_note',post)
        self.assertNotIn('permission_reference',post)
        self.assertNotIn('source_reference',post)

    def test_unverified_never_displayed(self):
        x=self.sample()
        x['places'][0]['location_status']='unverified'
        self.assertEqual(parse_verified_child110_posts(x),[])

    def test_requires_designation_and_permission(self):
        for key in ['designation_verified','public_display_approved']:
            for value in [False,None,'true']:
                with self.subTest(key=key,value=value):
                    x=self.sample(); x['places'][0][key]=value
                    with self.assertRaises(ValueError):parse_verified_child110_posts(x)

    def test_rejects_geographic_guess(self):
        for lat,lon in [(0,0),('32.45',130.19),(True,130.19),(32.45,float('nan')), (32.6,130.2)]:
            with self.subTest(lat=lat,lon=lon):
                x=self.sample();x['places'][0].update(latitude=lat,longitude=lon)
                with self.assertRaises(ValueError):parse_verified_child110_posts(x)

    def test_rejects_unsupported_verification_method(self):
        x=self.sample();x['places'][0]['verification_method']='generic_google_search'
        with self.assertRaises(ValueError):parse_verified_child110_posts(x)

    def test_home_needs_operator_consent(self):
        x=self.sample()
        x['places'][0].update(verification_method='onsite_with_consent',permission_basis='official_public_map')
        with self.assertRaises(ValueError):parse_verified_child110_posts(x)

    def test_home_requires_explicit_permission_and_masks_name(self):
        x=self.sample()
        x['places'][0].update(type='home', name='表示してはいけない個人名')
        self.assertEqual(parse_verified_child110_posts(x)[0]['place_name'], '子ども110番の家（地域の協力先）')
        x['places'][0].update(permission_basis='official_public_map', verification_method='official_public_map')
        with self.assertRaises(ValueError):parse_verified_child110_posts(x)

    def test_public_map_must_be_official(self):
        x=self.sample()
        x['places'][0]['permission_basis']='official_public_map'
        with self.assertRaises(ValueError):parse_verified_child110_posts(x)
        x['places'][0]['verification_method']='official_public_map'
        self.assertEqual(len(parse_verified_child110_posts(x)),1)

    def test_missing_evidence_rejected(self):
        for field in ['source_reference','permission_reference','verified_at']:
            x=self.sample();x['places'][0][field]=''
            with self.assertRaises(ValueError):parse_verified_child110_posts(x)

    def test_duplicate_ids_and_coordinates_rejected(self):
        x=self.sample();x['places'].append(deepcopy(x['places'][0]))
        with self.assertRaises(ValueError):parse_verified_child110_posts(x)
        x['places'][1]['id']='test-shop-2'
        with self.assertRaises(ValueError):parse_verified_child110_posts(x)

    def test_input_immutable(self):
        x=self.sample();before=deepcopy(x)
        parse_verified_child110_posts(x)
        self.assertEqual(x,before)

if __name__=='__main__':unittest.main()
