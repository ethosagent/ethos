import unittest
from lib.first import first
class T(unittest.TestCase):
    def test_empty(self):
        self.assertIsNone(first([]))
if __name__ == '__main__':
    unittest.main()
