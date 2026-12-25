from kit import *


DETAIL = 1.0


def build():
    # twin racing stripes painted into bonnet and boot
    p = car(3.9, 1.9, 'sky', tyre=0.4108, roof='white', cabin=0.46, cabin_x=-0.2, ch=0.55, deck_y=(0.36, 0.12),
            deck=lambda x, y: 'white' if 0.12 < y < 0.36 else None)
    deck = 0.294 + 0.62
    p.append(box('spoiler', (0.3, 1.62, 0.07), loc=(-1.8, 0, deck + 0.23), color='navy', bev=0.02, seg=1))
    for y in (-0.55, 0.55):
        p.append(box(f'strut{y}', (0.14, 0.08, 0.26), loc=(-1.8, y, deck + 0.1), color='navy', bev=0.02, seg=1))
    return finish(join(p, 'car_c'), mass=7.328, lod=[0.5, 0.36])
