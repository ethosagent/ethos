import unicodedata
def norm_key(s):
    return unicodedata.normalize('NFKC', s).casefold()
