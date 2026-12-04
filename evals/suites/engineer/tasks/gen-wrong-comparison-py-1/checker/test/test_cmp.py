import unittest
from lib.cmp import in_range
class T(unittest.TestCase):
    def test_edge(self):
        self.assertTrue(in_range(6, 6, 11))
if __name__ == '__main__':
    unittest.main()
