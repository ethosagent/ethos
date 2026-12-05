import unittest
from lib.bounds import last
class T(unittest.TestCase):
    def test_last(self):
        self.assertEqual(last([1,2,2]), 2)
if __name__ == '__main__':
    unittest.main()
