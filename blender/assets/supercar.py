"""Supercar (car-show event): low wedge, hot-pink paint, black glasshouse, big rear wing, side intakes,
twin exhausts, LED light strips and gold wheels."""
from kit import *


DETAIL = 1.0


def build():
    L, W = 4.5, 2.05
    top = 0.28 + 0.46
    black = 'gloss_black'
    p = car(L, W, 'hot_pink', roof=black, glass='glass', cabin=0.52, cabin_x=-0.07, H=0.46, ch=0.3, r=0.4, trim=black, sill=black, hub='gold', cap=black,
            nose=0.16, rake=(0.85, 0.75), cuts=(-0.85, -0.35, 1.05, 1.7), deck_y=(0.62, 0.3),
            side=lambda x, k: black if -0.85 < x < -0.35 else None,                       # intakes ahead of the rear wheels
            deck=lambda x, y: black if 1.05 < x < 1.7 and 0.3 < y < 0.62 else None)       # bonnet vents
    p += [box('splitter', (0.35, W * 0.98, 0.07), loc=(L / 2 + 0.05, 0, 0.18), color=black, bev=0.02, seg=1),
          box('diffuser', (0.3, W * 0.8, 0.18), loc=(-L / 2 - 0.02, 0, 0.25), color=black, bev=0.03, seg=1),
          box('led_front', (0.06, W * 0.62, 0.06), loc=(L / 2 + 0.0, 0, top - 0.24), color='glow_white', bev=0.02, seg=1),
          box('led_rear', (0.06, W * 0.7, 0.07), loc=(-L / 2 - 0.0, 0, top - 0.2), color='siren_red', bev=0.02, seg=1),
          box('wing', (0.46, W * 0.95, 0.08), loc=(-L / 2 + 0.3, 0, top + 0.42), color=black, bev=0.025, seg=1, rot=(0, -0.08, 0))]
    for k in range(3):
        p.append(box(f'louvre{k}', (0.12, 0.9, 0.07), loc=(-1.42 - k * 0.2, 0, top + 0.025), color=black, bev=0.02, seg=1, rot=(0, 0.35, 0)))
    for s in (-1, 1):
        p += [box(f'wing_post{s}', (0.16, 0.08, 0.42), loc=(-L / 2 + 0.32, s * 0.55, top + 0.2), color=black, bev=0.02, seg=1),
              box(f'endplate{s}', (0.5, 0.06, 0.24), loc=(-L / 2 + 0.3, s * W * 0.48, top + 0.4), color='hot_pink', bev=0.02, seg=1),
              cyl(f'exhaust{s}', 0.08, 0.14, loc=(-L / 2 - 0.1, s * 0.28, 0.3), color='chrome', seg=12, rot=(0, -math.pi / 2, 0), bev=0)]
    return tag(finish(join(p, 'supercar'), tier=2.483, mass=8, lod=[0.5, 0.36]), 'events', event='carshow', rare=True)
