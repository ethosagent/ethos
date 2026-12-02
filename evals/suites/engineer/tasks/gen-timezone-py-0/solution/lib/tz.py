from datetime import datetime, timezone
def utc_hour(iso):
    dt = datetime.fromisoformat(iso.replace('Z','+00:00'))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).hour
