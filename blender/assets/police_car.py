"""Response unit (heat 1+). 'beacon' clip spins the red/blue light bar."""
from kit import *


DETAIL = 1.0


def build():
    # blue doors and bonnet panel are painted into the shell
    p = car(4.2, 2.0, 'white', roof='white', cuts=(-0.95, 0.75, 1.05), deck_y=(0.72,),
            side=lambda x, k: 'police' if -0.95 < x < 0.75 else None,
            deck=lambda x, y: 'police' if x > 1.05 and y < 0.72 else None)
    p += [box('bar', (0.5, 1.4, 0.14), loc=(-0.6, 0, car_top() + 0.06), color='ink', bev=0.05, seg=1),
          box('push', (0.18, 1.5, 0.4), loc=(2.2, 0, 0.5), color='ink', bev=0.06, seg=2)]
    root = join(p, 'police_car')
    beacon = join([box('lr', (0.3, 0.5, 0.2), loc=(0, 0.3, 0), color='siren_red', bev=0.07, seg=2),
                   box('lb', (0.3, 0.5, 0.2), loc=(0, -0.3, 0), color='siren_blue', bev=0.07, seg=2),
                   cyl('hub', 0.1, 0.24, loc=(0, 0, -0.12), color='steel', seg=12, bev=0.02, bseg=1)], 'beacon')
    beacon.location = (-0.6, 0, car_top() + 0.2)
    parent(beacon, root)
    finish(root, tier=2.295, mass=8.495, kind='unit', unit='police', lod=[0.5, 0.36])
    spin(beacon, 'Z', frames=16, name='beacon')
    return root
