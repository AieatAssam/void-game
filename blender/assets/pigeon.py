from lib import *


DETAIL = 1.0


def build():
    # soft grey (concrete, not steel: steel shows its tread-plate scan on every upward face), white rump, two dark wing
    # bars, teal neck: the marks that say "pigeon" from above
    p = [sphere('body', 0.12, loc=(0, 0, 0.17), color='concrete', seg=18, scale=(1.45, 1, 0.95)),
         sphere('rump', 0.085, loc=(-0.095, 0, 0.2), color='white', seg=12, scale=(1.2, 0.85, 0.75)),
         sphere('neck', 0.085, loc=(0.1, 0, 0.23), color='teal', seg=14),
         sphere('head', 0.075, loc=(0.15, 0, 0.3), color='concrete', seg=14),
         cyl('beak', 0.024, 0.06, loc=(0.21, 0, 0.295), color='hazard', r2=0.005, rot=(0, math.pi / 2, 0), seg=6, bev=0),
         box('tail', (0.16, 0.12, 0.03), loc=(-0.19, 0, 0.2), color='asphalt_lt', bev=0.012, seg=1, rot=(0, -0.35, 0))]
    for s in (-1, 1):
        wing = sphere(f'wing{s}', 0.1, loc=(-0.03, s * 0.1, 0.19), color='steel', seg=16, scale=(1.5, 0.35, 0.7), rot=(0.25 * s, -0.2, 0))
        paint(wing, 'asphalt_lt')
        paint(wing, 'ink', faces=lambda f: -0.075 < f.center.x < -0.03 or f.center.x < -0.085)
        p += [wing,
              sphere(f'eye{s}', 0.02, loc=(0.196, s * 0.047, 0.315), color='ink', seg=8),
              box(f'foot{s}', (0.075, 0.045, 0.05), loc=(0.03, s * 0.04, 0.025), color='peach', bev=0.01, seg=1)]
    return finish(join(p, 'pigeon'), mass=0.05, lod=[0.4, 0.22])
