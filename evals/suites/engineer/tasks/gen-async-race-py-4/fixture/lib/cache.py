cache = {}
_stamp = 0
def bump():
    global _stamp
    _stamp += 1

def get(k):
    if k not in cache:
        cache[k] = k * 6 + _stamp
    return cache[k]
