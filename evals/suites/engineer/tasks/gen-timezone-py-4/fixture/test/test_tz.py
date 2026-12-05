import unittest
from lib.tz import utc_hour
class T(unittest.TestCase):
    def test_h(self):
        self.assertEqual(utc_hour('2020-01-01T12:00:00Z'), 12)
if __name__ == '__main__':
    unittest.main()
