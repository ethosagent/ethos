import unittest
from lib.take import take
class T(unittest.TestCase):
    def test_take(self):
        self.assertEqual(take([1,2,3,4], 3), [1,2,3])
if __name__ == '__main__':
    unittest.main()
