import unittest
from lib.norm import norm_key
class T(unittest.TestCase):
    def test_n(self):
        self.assertEqual(norm_key('Straße'), 'strasse')
if __name__ == '__main__':
    unittest.main()
