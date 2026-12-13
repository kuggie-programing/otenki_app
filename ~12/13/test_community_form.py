"""Static checks for the optional external information form; no network or live data."""
from html.parser import HTMLParser
from pathlib import Path
import re
import unittest

HERE = Path(__file__).resolve().parent
URL = 'https://forms.gle/QDCkbt51Eynv7v717'

class FormLinks(HTMLParser):
    def __init__(self, source):
        super().__init__()
        self.sections = []
        self.links = []
        self.feed(source)
    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'section':
            self.sections.append(attrs.get('id'))
        if tag == 'a' and attrs.get('href') == URL:
            self.links.append((tuple(self.sections), attrs))
    def handle_endtag(self, tag):
        if tag == 'section' and self.sections:
            self.sections.pop()

class CommunityFormTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.html = (HERE / 'index.html').read_text(encoding='utf-8')
        cls.links = FormLinks(cls.html).links
        cls.js = (HERE / 'main.js').read_text(encoding='utf-8')
        cls.sw = (HERE / 'sw.js').read_text(encoding='utf-8')
    def test_two_logged_in_screens(self):
        self.assertEqual(len(self.links), 2)
        self.assertEqual([x[0][0] for x in self.links], ['screen-dashboard','screen-hazard'])
        self.assertIn('body.auth-locked .community-report { display:none !important; }', self.html)
        self.assertIn('class="app-version-concept2 auth-locked"', self.html)
    def test_no_account_data_or_referrer(self):
        for _, attrs in self.links:
            self.assertEqual(attrs['href'], URL)
            self.assertEqual(attrs['target'], '_blank')
            self.assertEqual(set(attrs['rel'].split()), {'noopener','noreferrer'})
            self.assertEqual(attrs['referrerpolicy'], 'no-referrer')
            self.assertNotIn('onclick', attrs)
        self.assertNotIn(URL, self.js)
    def test_not_automatic_or_required(self):
        self.assertEqual(self.html.count(URL), 2)
        self.assertEqual(self.html.count('回答は自由です。'), 2)
        self.assertNotIn(URL, self.sw)
    def test_old_shell_cache_replaced(self):
        self.assertIn('otenki-20261212-community-form1', self.sw)
        self.assertNotIn('otenki-20261006-final-audited1', self.sw)
        self.assertIn('url.origin!==self.location.origin', self.sw)
    def test_no_teacher_module_or_config(self):
        self.assertFalse((HERE / 'school_share.py').exists())
        self.assertNotIn('OTENKI_SCHOOLS_JSON', (HERE / 'main.py').read_text(encoding='utf-8'))
        self.assertNotIn('/api/school', self.js)

if __name__ == '__main__':
    unittest.main()
