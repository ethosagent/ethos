cache = {}
_version = 0
def bump():
    global _version
    _version += 1
    cache.clear()
def get(k):
    if k not in cache:
        cache[k] = k * 6
    return cache[k]
