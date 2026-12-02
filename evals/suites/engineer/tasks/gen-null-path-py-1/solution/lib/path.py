def join_parent(parent, child):
    if parent is None or child is None:
        return ''
    return f"{parent}/{child}"
