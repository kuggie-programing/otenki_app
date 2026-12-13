"""Regression tests for the 2026-12-13 catalog addition (no live accounts)."""
import ast
import copy
import json
import tempfile
import threading
import unittest
from pathlib import Path
from seed_catalog import (load_initial_places, parse_initial_places,
    parse_verified_seed_posts, exclude_duplicate_legacy_danger, LEGACY_DANGER_ALIASES)
from app_core import JsonStore

HERE = Path(__file__).resolve().parent
EXPECTED = {
    'amako': ('天高前交差点', 32.455320519426245, 130.1824267519266, '交通量が多く車がスピードを出している。'),
    'mutsumi-fiveway': ('睦橋五差路', 32.456896460480586, 130.18606958373186, '天高生の登下校、自転車、車の通行量が多い。'),
    'ntt': ('NTT前交差点', 32.45579317599408, 130.1853969299427, '通学路のため朝夕の登下校、車や自転車の交通量が多い。'),
    'nakayama': ('中山家具前交差点', 32.45030876780609, 130.19687083038787, '朝夕の登下校時、車や自転車の交通量が多い。(信号無視もある。)'),
    'sato': ('里商事前三差路', 32.45186218404875, 130.1958185866791, '自転車、車の交通量が多い。通学路のため登下校時の横断に注意。'),
    'hotto-motto': ('ほっともっと前交差点', 32.45826515976992, 130.1870732167011, '交通量が多い交差点。'),
    'otomeja': ('乙女蛇運動広場付近(地域)', 32.44946031819716, 130.18881270445874, '暗く見通しが悪く危険なうえ、道がとても細い、そして斜面崩れの危険、池の周囲など様々な危険が付近に大量にある。遊びに行く際には厳重注意を!!'),
}

class SeedUpdateTests(unittest.TestCase):
    def setUp(self):
        self.canonical = load_initial_places()
        self.legacy_raw = json.loads((HERE/'hondo_danger_seed.json').read_text())

    def test_exact_operator_input(self):
        new = [p for p in self.canonical if p['seed_source']=='user-provided-20261213']
        self.assertEqual(len(new), 7)
        for p in new:
            self.assertEqual((p['place_name'],p['latitude'],p['longitude'],p['text']), EXPECTED[p['id'].rsplit(':',1)[1]])
            self.assertEqual(p['kind'], 'danger')
            self.assertTrue(p['system_seed'])
        self.assertEqual(len([p for p in self.canonical if p['seed_source']=='user-provided-20261130']),12)

    def test_nearly_identical_catalog_point_rejected(self):
        dup = copy.deepcopy(self.canonical)
        dup[-1]['latitude'] = dup[0]['latitude'] + 0.000000001
        dup[-1]['longitude'] = dup[0]['longitude']
        with self.assertRaises(ValueError): parse_initial_places(dup)

    def test_legacy_aliases_only_suppressed_when_canonical_exists(self):
        data = copy.deepcopy(self.legacy_raw)
        for i,p in enumerate(data['places']):
            p.update(location_status='verified',latitude=32.41+i*.001,longitude=130.15,verified_at='2026-12-13')
        legacy = parse_verified_seed_posts(data)
        self.assertEqual(len(legacy),10)
        snapshot=copy.deepcopy(legacy)
        self.assertEqual(exclude_duplicate_legacy_danger(legacy,self.canonical),[])
        self.assertEqual(exclude_duplicate_legacy_danger(legacy,[]),legacy)
        self.assertEqual(legacy,snapshot)
        self.assertEqual(len(LEGACY_DANGER_ALIASES),10)

    def test_unknown_legacy_duplicate_coordinate_and_distinct_neighbor(self):
        point=next(p for p in self.canonical if p['kind']=='danger')
        base=dict(id='seed:hondo-minami:other-test',latitude=point['latitude'],longitude=point['longitude'])
        nearby=dict(base,id='seed:hondo-minami:nearby',latitude=point['latitude']+.00002)
        self.assertEqual(exclude_duplicate_legacy_danger([base,nearby],self.canonical),[nearby])

    def test_old_new_accounts_and_personal_same_point_survive(self):
        # Execute the unmodified route body, using a temporary on-disk JsonStore.
        # Auth decorators and HTTP serialization are replaced, not tested here.
        tree=ast.parse((HERE/'main.py').read_text())
        fn=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='get_hazards'); fn.decorator_list=[]
        point=self.canonical[-1]
        own=dict(point,id='personal-old',author_id='old',author='old',system_seed=False)
        other=dict(point,id='personal-stranger',author_id='stranger',author='stranger',system_seed=False)
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'db.json'
            data={'users':{'old':{'id':'old'},'stranger':{'id':'stranger'}},'hazard_posts':{p['id']:p for p in (own,other)}}
            path.write_text(json.dumps(data,ensure_ascii=False))
            store=JsonStore(str(path), {'users':{},'hazard_posts':{}}, threading.RLock())
            env=dict(load_data=store.read,get_friend_ids=lambda d,u:[],jsonify=lambda obj:obj,VALID_PLACE_KINDS={'help','danger'},VERIFIED_SEED_POSTS=[],VERIFIED_CHILD110_SEED_POSTS=[],HONDO_INITIAL_POSTS=self.canonical)
            exec(compile(ast.Module(body=[fn],type_ignores=[]),'main.py','exec'),env)
            before=path.read_bytes()
            for _ in range(3):
                posts=env['get_hazards']({'id':'old'})['posts']
                self.assertEqual(posts[0],own)
                self.assertEqual(posts[1:],self.canonical)
                self.assertEqual(len({p['id'] for p in posts}),20)
            self.assertEqual(before,path.read_bytes())
            # Simulate a newly registered user, then read from a fresh store.
            data['users']['new']={'id':'new'}
            path.write_text(json.dumps(data,ensure_ascii=False))
            env['load_data']=JsonStore(str(path),{'users':{},'hazard_posts':{}},threading.RLock()).read
            before=path.read_bytes()
            for uid in ('new','old','stranger','new'):
                posts=env['get_hazards']({'id':uid})['posts']
                self.assertEqual([p for p in posts if p['system_seed']],self.canonical)
                self.assertEqual(len({p['id'] for p in posts}),len(posts))
                self.assertEqual([p['author_id'] for p in posts if not p['system_seed']],[] if uid=='new' else [uid])
            self.assertEqual(before,path.read_bytes())

if __name__=='__main__': unittest.main()
