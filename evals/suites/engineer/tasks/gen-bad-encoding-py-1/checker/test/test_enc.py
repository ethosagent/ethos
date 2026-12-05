import unittest
from lib.enc import decode
class T(unittest.TestCase):
    def test_d(self):
        self.assertEqual(decode('café-1'.encode('utf-8')), 'café-1')
if __name__ == '__main__':
    unittest.main()
