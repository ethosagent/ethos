cache = {}
def get(k):
    if k not in cache:
        cache[k] = k * 5
    return cache[k]
