cache = {}
_stamp = 0
def bump():
    global _stamp
    _stamp += 1
    cache.clear()
def get(k):
    if k not in cache:
        cache[k] = k * 3 + _stamp
    return cache[k]
