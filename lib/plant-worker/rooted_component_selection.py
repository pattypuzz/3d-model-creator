"""Keep terminal source stems only when they support a retained organ or branch."""


def productive_closure(parents, selected, dependent_counts):
    productive = {index for index in selected if dependent_counts.get(index, 0)>0}
    for index in tuple(productive):
        while parents[index] is not None:
            index=parents[index]
            if index not in selected:
                raise RuntimeError('Retained source cohort has an unselected parent.')
            productive.add(index)
    return productive


def anchored_cohort(candidates, seeds, connected):
    """Return a rooted link map; isolated or disconnected cards are excluded."""
    remaining = set(candidates)-set(seeds)
    links = {seed:None for seed in seeds}
    queue = sorted(seeds)
    while queue:
        current=queue.pop(0)
        for candidate in sorted(remaining):
            if connected(current,candidate):
                remaining.remove(candidate)
                links[candidate]=current
                queue.append(candidate)
    return links


def exact_atlas_organ(kind, u, v, face_count):
    """Exact owned atlas UV tiles; v uses glTF image-top convention."""
    if face_count > 8:
        return None
    if kind == 'lavender':
        if .465 <= u < .74 or (u >= .74 and v >= .5):
            return 'flower'
        return 'foliage'
    if kind == 'silver-bush-lupine':
        if u < .235:
            return 'support-detail'
        if v < .4 or (u > .62 and v < .77):
            return 'foliage'
        return 'flower'
    return None
