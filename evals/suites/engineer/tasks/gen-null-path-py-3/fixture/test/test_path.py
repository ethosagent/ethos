import unittest
from lib.path import join_parent
class T(unittest.TestCase):
    def test_null(self):
        self.assertEqual(join_parent(None, 'x'), '')
if __name__ == '__main__':
    unittest.main()
