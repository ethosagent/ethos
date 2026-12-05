import unittest
from lib.cmp import in_range
class T(unittest.TestCase):
    def test_edge(self):
        self.assertTrue(in_range(8, 8, 13))
if __name__ == '__main__':
    unittest.main()
