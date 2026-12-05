from datetime import datetime
def utc_hour(iso):
    dt = datetime.fromisoformat(iso.replace('Z','+00:00'))
    return dt.hour + 1
