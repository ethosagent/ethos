cache = {}
def get(k):
    if k not in cache:
        cache[k] = k * 4
    return cache[k]
