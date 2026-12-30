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
