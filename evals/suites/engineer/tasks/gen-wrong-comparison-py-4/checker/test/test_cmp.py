import unittest
from lib.cmp import in_range
class T(unittest.TestCase):
    def test_edge(self):
        self.assertTrue(in_range(9, 9, 14))
if __name__ == '__main__':
    unittest.main()
