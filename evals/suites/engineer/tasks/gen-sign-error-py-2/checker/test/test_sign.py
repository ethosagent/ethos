import unittest
from lib.sign import abs_val
class T(unittest.TestCase):
    def test_abs(self):
        self.assertEqual(abs_val(-6), 6)
if __name__ == '__main__':
    unittest.main()
