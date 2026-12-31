"""Deterministically retain nested, root-connected woody components."""
import collections
import math


def branch_selection(parents, root, order, fraction, priority=()):
    """Nested parent-before-child ranking, emphasizing larger scaffold subtrees."""
    children = collections.defaultdict(list)
    rank = {group:i for i,group in enumerate(order)}
    for group,parent in parents.items():
        if parent is not None:
            children[parent].append(group)
    for group in children:
        children[group].sort(key=rank.__getitem__)
    # Interleave the dominant upper scaffolds instead of retaining every twig
    # on one side of the tree before the next side acquires any branches.
    def subtree(group):
        result = [group]
        cohorts = [subtree(child) for child in children[group]]
        for i in range(max((len(cohort) for cohort in cohorts),default=0)):
            result.extend(cohort[i] for cohort in cohorts if i<len(cohort))
        return result
    rooted = [root]
    cohorts = sorted((subtree(child) for child in children[root]), key=lambda cohort: (-len(cohort),rank[cohort[0]]))
    # Admit a few primary scaffolds together, then acquire more as the stage
    # advances. Within each scaffold keep whole smaller branches in hierarchy order.
    for start in range(0,len(cohorts),3):
        batch = cohorts[start:start+3]
        for i in range(max(len(cohort) for cohort in batch)):
            rooted.extend(cohort[i] for cohort in batch if i<len(cohort))
    # The intact leader reaches the source crown. Admit source apical shoots
    # before filling the scaffold quota so we do not expose an artificial bare
    # pole by retaining the trunk while omitting the foliage it supports.
    required = {root}
    for group in priority:
        while group not in required:
            required.add(group)
            group = parents[group]
    ordered = [group for group in rooted if group in required]
    ordered.extend(group for group in rooted if group not in required)
    count = max(len(required), math.ceil(len(rooted)*fraction))
    return set(ordered[:count])


