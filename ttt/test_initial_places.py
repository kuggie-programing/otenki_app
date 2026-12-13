import ast
import copy
import json
import logging
import tempfile
import unittest
from pathlib import Path
from ttt.seed_catalog import load_initial_places, parse_initial_places, load_catalog_safely

HERE = Path(__file__).resolve().parent

class InitialPlacesTests(unittest.TestCase):
    def setUp(self):
        self.raw = json.loads((HERE / 'hondo_initial_places.json').read_text(encoding='utf-8'))
    def test_exact_payload(self):
        self.assertEqual(load_initial_places(), self.raw)
        self.assertEqual(len(self.raw), 12)
        self.assertEqual(sum(p['kind']=='help' for p in self.raw), 7)
        self.assertEqual(sum(p['kind']=='danger' for p in self.raw), 5)
    def test_invalid_inputs(self):
        for field, value in [('latitude', True), ('latitude', float('nan')), ('longitude', 0), ('kind', 'safe'), ('category', 'child110'), ('place_type', 'danger'), ('text', ''), ('id', 'bad')]:
            with self.subTest(field=field):
                bad = copy.deepcopy(self.raw); bad[0][field] = value
                with self.assertRaises(ValueError): parse_initial_places(bad)
    def test_duplicate_ids_and_points(self):
        for field in ('id', 'point'):
            bad = copy.deepcopy(self.raw)
            if field=='id': bad[1]['id']=bad[0]['id']
            else: bad[1]['latitude'],bad[1]['longitude']=bad[0]['latitude'],bad[0]['longitude']
            with self.assertRaises(ValueError): parse_initial_places(bad)
    def test_metadata_not_trusted(self):
        bad = copy.deepcopy(self.raw); bad[0].update(author_id='person', image='unsafe', system_seed=False, private='secret')
        self.assertEqual(parse_initial_places(bad), self.raw)
    def test_invalid_catalog_degrades(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/'data.json'; logger=logging.getLogger('seed-test')
            with self.assertLogs(logger, level='ERROR'):
                self.assertEqual(load_catalog_safely(load_initial_places,path,logger),([],False))
                path.write_text('{broken')
                self.assertEqual(load_catalog_safely(load_initial_places,path,logger),([],False))
    def test_actual_hazards_function_without_flask(self):
        # Execute the real route body, replacing only the Flask/auth/DB boundaries.
        tree=ast.parse((HERE/'main.py').read_text(encoding='utf-8'))
        fn=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='get_hazards'); fn.decorator_list=[]
        private={'id':'own','author_id':'a','kind':'help','created_at':'2026-01-01'}
        friend={'id':'friend','author_id':'b','kind':'danger','created_at':'2026-01-02'}
        stranger={'id':'stranger','author_id':'c','kind':'danger','created_at':'2026-01-03'}
        data={'hazard_posts':{p['id']:p for p in (private,friend,stranger)}}; before=copy.deepcopy(data)
        env=dict(load_data=lambda:data, get_friend_ids=lambda data,uid:['b'] if uid=='a' else [], jsonify=lambda obj:obj, VALID_PLACE_KINDS={'help','danger'}, VERIFIED_SEED_POSTS=[], VERIFIED_CHILD110_SEED_POSTS=[], HONDO_INITIAL_POSTS=load_initial_places())
        exec(compile(ast.Module(body=[fn],type_ignores=[]),'main.py','exec'),env)
        for _ in range(3):
            posts=env['get_hazards']({'id':'a'})['posts']; self.assertEqual([p['id'] for p in posts[:2]],['friend','own']); self.assertEqual(posts[2:],self.raw); self.assertEqual(len({p['id'] for p in posts}),14)
        self.assertEqual(env['get_hazards']({'id':'c'})['posts'][1:],self.raw)
        self.assertEqual(data,before)
        env['HONDO_INITIAL_POSTS']=[]
        self.assertEqual(len(env['get_hazards']({'id':'a'})['posts']),2)

if __name__=='__main__': unittest.main()
