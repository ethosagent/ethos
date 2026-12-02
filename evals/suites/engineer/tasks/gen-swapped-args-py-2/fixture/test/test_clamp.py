import unittest
from lib.clamp import clamp
class T(unittest.TestCase):
    def test_c(self):
        self.assertEqual(clamp(5, 0, 10), 5)
        self.assertEqual(clamp(-1, 0, 10), 0)
if __name__ == '__main__':
    unittest.main()
