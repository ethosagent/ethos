import unittest
from lib.store import value, refresh
class T(unittest.TestCase):
    def test_refresh(self):
        refresh(4)
        self.assertEqual(value(), 4)
if __name__ == '__main__':
    unittest.main()
