cache = {}
def get(k):
    if k not in cache:
        cache[k] = k * 2
    return cache[k]
