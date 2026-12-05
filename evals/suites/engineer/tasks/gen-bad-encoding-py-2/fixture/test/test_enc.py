import unittest
from lib.enc import decode
class T(unittest.TestCase):
    def test_d(self):
        self.assertEqual(decode('café-2'.encode('utf-8')), 'café-2')
if __name__ == '__main__':
    unittest.main()
