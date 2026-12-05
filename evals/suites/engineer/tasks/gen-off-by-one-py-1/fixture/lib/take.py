def take(arr, k):
    if k <= 0:
        return []
    return arr[: max(0, k - 2)]
