"""Rare: the mayor's stretch limo with flags."""
from kit import *


DETAIL = 1.0


def build():
    # gold sills and wheel caps against gloss black
    p = car(6.4, 2.0, 'gloss_black', roof='gloss_black', cabin=0.62, cabin_x=-0.05, cuts=(-1.3, 1.3), sill='gold', cap='gold')
    for s in (-1, 1):
        p += [cyl(f'flagpole{s}', 0.025, 0.55, loc=(2.95, s * 0.8, 0.85), color='gold', seg=6, bev=0),
              box(f'flag{s}', (0.36, 0.04, 0.24), loc=(2.78, s * 0.8, 1.27), color=('red', 'police')[s > 0], bev=0.01, seg=1)]
    p.append(box('crest', (0.08, 0.4, 0.26), loc=(3.22, 0, 0.8), color='gold', bev=0.03, seg=1))
    ob = join(p, 'mayor_limo')
    finish(ob, tier=3.371, mass=12.478, lod=[0.5, 0.36])
    ob['rare'] = True
    return ob
