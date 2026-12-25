"""1950s cruiser (car-show event): two-tone mint and cream, sweeping tailfins with rocket lamps,
whitewall tyres, bullet bumpers and a hood ornament."""
from kit import *


DETAIL = 1.0


def build():
    L, W = 5.0, 2.05
    p = car(L, W, 'mint', roof='cream', cabin=0.42, cabin_x=-0.1, H=0.6, ch=0.52, r=0.42, trim='chrome', sill='chrome', hub='chrome', cap='red',
            whitewall='white', cuts=(-1.1, 1.1), deck_y=(0.1,), deck=lambda x, y: 'cream' if y < 0.1 and x > 0 else None,
            side=lambda x, k: 'cream' if k == 0 or x < 0.4 else None)
    top = 0.294 + 0.6
    for s in (-1, 1):
        y = s * (W / 2 - 0.12)
        # tailfin: a fat blade rising toward the back, rocket lamp in its tip
        fin = mesh(f'fin{s}', [(-0.75, y - 0.02, top - 0.06), (-0.75, y + 0.02, top - 0.06), (-L / 2 - 0.02, y - 0.09, top - 0.1), (-L / 2 - 0.02, y + 0.09, top - 0.1),
                               (-L / 2 + 0.1, y - 0.045, top + 0.36), (-L / 2 + 0.1, y + 0.045, top + 0.36)],
                   [(0, 1, 5, 4), (2, 4, 5, 3), (0, 4, 2), (1, 3, 5), (0, 2, 3, 1)], color='mint')
        p += [bevel(fin, 0.025, 1),
              sphere(f'rocket{s}', 0.1, loc=(-L / 2 - 0.02, y, top + 0.1), color='siren_red', seg=12, scale=(1.7, 1, 1)),
              sphere(f'bullet{s}', 0.1, loc=(L / 2 + 0.2168, s * 0.45, 0.4), color='chrome', seg=12, scale=(1.6, 1, 1))]
    p += [box('ornament', (0.34, 0.07, 0.09), loc=(L / 2 - 0.42, 0, top + 0.02), color='chrome', bev=0.03, seg=1)]
    return tag(finish(join(p, 'classic_car'), tier=2.788, mass=9, lod=[0.5, 0.36]), 'events', event='carshow', rare=True)
