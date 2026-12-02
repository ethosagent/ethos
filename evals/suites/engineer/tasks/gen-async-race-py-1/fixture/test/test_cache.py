import unittest
from lib.cache import get, bump
class T(unittest.TestCase):
    def test_inval(self):
        self.assertEqual(get(3), 9)
        bump()
        self.assertEqual(get(3), 10)
if __name__ == '__main__':
    unittest.main()
