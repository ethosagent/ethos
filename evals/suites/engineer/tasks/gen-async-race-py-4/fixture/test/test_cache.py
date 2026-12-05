import unittest
from lib.cache import get, bump
class T(unittest.TestCase):
    def test_inval(self):
        self.assertEqual(get(3), 18)
        bump()
        self.assertEqual(get(3), 19)
if __name__ == '__main__':
    unittest.main()
