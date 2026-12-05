import unittest
from lib.store import value, refresh
class T(unittest.TestCase):
    def test_refresh(self):
        refresh(6)
        self.assertEqual(value(), 6)
if __name__ == '__main__':
    unittest.main()
