"""Shared helpers for timestamp coverage ranges and page slicing.

Kept dependency-free so market, CFD and Exness caches can share the same
inclusive-range semantics without importing the HTTP server.
"""


def merge_touching_ranges(ranges):
    if not ranges:
        return []
    ordered = sorted((int(start), int(end)) for start, end in ranges)
    merged = [list(ordered[0])]
    for start, end in ordered[1:]:
        if start <= merged[-1][1] + 1:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])
    return [(start, end) for start, end in merged]


def missing_ranges_from_coverage(coverage, start_timestamp, end_timestamp):
    """Subtract sorted/unsorted inclusive coverage ranges from a request window.

    ``coverage`` is an iterable of ``(start, end)`` pairs. Gaps, overlaps and
    out-of-window ranges are tolerated; only the requested window is returned.
    """
    start_timestamp = int(start_timestamp)
    end_timestamp = int(end_timestamp)
    missing = []
    cursor = start_timestamp
    ordered = sorted(
        (int(left), int(right)) for left, right in coverage if int(left) <= int(right)
    )
    for left, right in ordered:
        if right < cursor:
            continue
        if left > end_timestamp:
            break
        if left > cursor:
            missing.append((cursor, min(end_timestamp, left - 1)))
        cursor = max(cursor, right + 1)
        if cursor > end_timestamp:
            break
    if cursor <= end_timestamp:
        missing.append((cursor, end_timestamp))
    return missing


def page_ranges(start_timestamp, end_timestamp, span):
    """Yield inclusive ``(start, end)`` pages covering the requested window."""
    cursor = int(start_timestamp)
    end_timestamp = int(end_timestamp)
    span = int(span)
    if span <= 0:
        raise ValueError("page span must be positive")
    while cursor <= end_timestamp:
        page_end = min(end_timestamp, cursor + span - 1)
        yield cursor, page_end
        cursor = page_end + 1
