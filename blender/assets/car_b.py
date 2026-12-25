from kit import *


DETAIL = 1.0


def build():
    p = car(3.6, 1.85, 'mint', tyre=0.4108, roof='white', cabin=0.6, cabin_x=-0.05, ch=0.7)
    top = car_top(ch=0.7)
    for y in (-0.42, 0, 0.42):  # roof rack: three fat rails under a strapped suitcase and a bedroll
        p.append(box(f'rail{y}', (1.35, 0.08, 0.07), loc=(-0.2, y, top + 0.035), color='ink', bev=0.02, seg=1))
    p += [box('bag', (0.86, 0.94, 0.3), loc=(-0.25, 0, top + 0.21), color='butter', bev=0.08, seg=2),
          box('roll', (0.24, 0.94, 0.2), loc=(0.33, 0, top + 0.16), color='red', bev=0.07, seg=2)]
    for y in (-0.26, 0.26):
        p.append(box(f'strap{y}', (0.88, 0.1, 0.32), loc=(-0.25, y, top + 0.21), color='clay', bev=0.08, seg=1))
    return finish(join(p, 'car_b'), mass=7.188, lod=[0.5, 0.36])
