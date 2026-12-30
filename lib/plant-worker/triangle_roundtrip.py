"""Compare full geometric triangle multisets across vertex splitting and reordering."""
from collections import defaultdict
from itertools import permutations, product
from math import dist, floor


NEIGHBORS = tuple(product((-1,0,1),repeat=3))
ORDERS = tuple(permutations(range(3)))


def match_triangles(expected, actual, tolerance):
    """Return the largest matched corner distance, rejecting any missing or changed triangle."""
    if len(expected) != len(actual) or tolerance <= 0:
        raise ValueError('Triangle multiset count or tolerance mismatch.')

    def cell(triangle):
        return tuple(floor(sum(point[axis] for point in triangle)/(3*tolerance)) for axis in range(3))

    bins = defaultdict(set)
    for index,triangle in enumerate(actual):
        bins[cell(triangle)].add(index)
    maximum = 0.
    for triangle in expected:
        center = cell(triangle)
        candidates = []
        for dx,dy,dz in NEIGHBORS:
            bucket = (center[0]+dx,center[1]+dy,center[2]+dz)
            for index in bins.get(bucket,()):
                other = actual[index]
                gap = min(max(dist(triangle[i],other[order[i]]) for i in range(3)) for order in ORDERS)
                if gap <= tolerance:
                    candidates.append((gap,index,bucket))
        if not candidates:
            raise ValueError('Triangle multiset has an unmatched geometric triangle.')
        gap,index,bucket = min(candidates)
        bins[bucket].remove(index)
        maximum = max(maximum,gap)
    return maximum
