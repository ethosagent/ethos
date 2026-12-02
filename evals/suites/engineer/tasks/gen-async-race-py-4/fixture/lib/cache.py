cache = {}
def get(k):
    if k not in cache:
        cache[k] = k * 6
    return cache[k]
