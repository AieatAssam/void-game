"""Region pack (army): a chunky olive six-wheel army truck with a canvas-covered load bed, star roundels,
a spare wheel and jerry cans. Convoys of these roll to roadblocks (and are snacks for the hole)."""
from kit import *


DETAIL = 1.0


def build():
    L, W = 6.4, 2.6
    f = L / 2
    ribs = [-2.9 + k * 0.72 for k in range(6)]
    p = [box('chassis', (L, W - 0.6, 0.4), loc=(0, 0, 1.0), color='ink', bev=0.06, seg=1),
         shell_z('cab', [(1.1, f - 2.0, f - 0.2, W / 2), (2.05, f - 2.0, f - 0.2, W / 2), (2.16, f - 2.0, f - 0.22, W / 2 - 0.03), (2.72, f - 2.0, f - 0.38, W / 2 - 0.1),
                         (2.84, f - 2.0, f - 0.4, W / 2 - 0.1), (2.92, f - 1.9, f - 0.56, W / 2 - 0.26)],
                 lambda i, k: 'glass' if i == 2 and k in (0, 4) else 'olive', xm=f - 1.25, corner=0.26, caps=('ink', 'olive')),
         shell_x('hood', f - 0.6, f + 0.72, [(0.92, 1.05), (1.0, 1.12), (1.0, 1.7), (0.9, 1.94), (0.62, 2.06), (0, 2.1)], lambda x, k: 'olive', rnd=0.16, caps=('olive', 'olive')),
         box('grille', (0.12, 1.2, 0.62), loc=(f + 0.7, 0, 1.55), color='ink', bev=0.04, seg=1),
         box('bump', (0.24, W, 0.26), loc=(f + 0.7, 0, 1.05), color='ink', bev=0.07, seg=1),
         box('bed', (L - 2.2, W, 0.5), loc=(-1.1, 0, 1.45), color='olive', bev=0.08, seg=1),
         # canvas tilt pulled over six hoops: the hoops show as raised olive ribs, the cloth sags between them
         shell_x('canvas', -3.2, 0.95, [(1.2, 1.7), (1.2, 2.5), (1.13, 2.95), (0.92, 3.3), (0.58, 3.5), (0, 3.56)],
                 lambda x, k: 'olive' if any(abs(x - r) < 0.07 for r in ribs) else 'clay',
                 cuts=[r + d for r in ribs for d in (-0.14, -0.06, 0.06, 0.14)], rnd=0.16, caps=('clay', 'clay'),
                 bulge=lambda x: 0.04 if any(abs(x - r) < 0.07 for r in ribs) else 0.0),
         cyl('spare', 0.5, 0.35, loc=(f - 2.12, -W / 2 - 0.05, 1.8), color='ink', seg=16, rot=(math.pi / 2, 0, 0), bev=0.08, bseg=1),
         lathe('top', [(0.5, 0.0), (0.5, 0.05), (0.0, 0.05)], loc=(f - 1.35, 0, 2.89), color='white', seg=16)]
    for s in (-1, 1):
        p += [cyl(f'lamp{s}', 0.17, 0.12, loc=(f + 0.7, s * 0.8, 1.72), color='glow_white', seg=12, rot=(0, math.pi / 2, 0), bev=0.03, bseg=1),
              box(f'can{s}', (0.34, 0.24, 0.48), loc=(0.78, s * (W / 2 - 0.09), 1.45), color='sand', bev=0.05, seg=1),
              lathe(f'round{s}', [(0.42, 0.0), (0.42, 0.035), (0.0, 0.035)], loc=(f - 1.1, s * (W / 2 - 0.01), 1.62), color='white', seg=16, rot=(-s * math.pi / 2, 0, 0))]
        for x in (f - 0.4, -0.9, -2.3):
            p += toy_wheel(f'tyre{x}{s}', 0.55, 0.45, x, s * (W / 2 - 0.199), hub='olive', cap='sand')
    return finish(tag(join(p, 'army_truck'), 'region'), tier=3.61, mass=31.554, kind='unit', unit='truck', lod=[0.5, 0.2])
