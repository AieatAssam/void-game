"""Response unit (heat 2+): pours concrete that shrinks the hole. 'drum' clip spins the mixer."""
from kit import *


DETAIL = 1.0


def build():
    L, W = 7.6, 2.5
    f = L / 2
    p = [box('chassis', (L - 0.4, 1.5, 0.44), loc=(-0.1, 0, 0.9), color='ink', bev=0.08, seg=1),
         shell_z('cab', [(0.95, f - 1.95, f - 0.06, W / 2 - 0.08), (1.1, f - 1.95, f, W / 2), (1.8, f - 1.95, f, W / 2), (1.94, f - 1.95, f - 0.04, W / 2 - 0.02),
                         (2.55, f - 1.95, f - 0.3, W / 2 - 0.1), (2.68, f - 1.95, f - 0.32, W / 2 - 0.1), (2.8, f - 1.85, f - 0.5, W / 2 - 0.26)],
                 lambda i, k: 'glass' if i == 3 and k in (0, 4) else 'white' if i > 3 else 'hazard', xm=f - 1.2, corner=0.24, caps=('ink', 'white')),
         box('grill', (0.14, 1.5, 0.5), loc=(f + 0.0, 0, 1.4), color='ink', bev=0.04, seg=1),
         box('beacon', (0.34, 0.9, 0.17), loc=(f - 1.1, 0, 2.875), color='warn', bev=0.05, seg=1),
         box('bump', (0.3, W, 0.36), loc=(f + 0.025, 0, 0.8), color='pearl', bev=0.1, seg=2),
         box('tank', (0.9, 0.9, 0.62), loc=(f - 2.42, -0.8, 1.42), color='white', bev=0.18, seg=2),
         box('chute', (1.0, 0.56, 0.2), loc=(-f - 0.206, 0, 1.6), color='hazard', bev=0.05, seg=1, rot=(0, 0.5, 0)),
         box('cradle_f', (0.4, 1.0, 1.0), loc=(1.35, 0, 1.55), color='police', bev=0.08, seg=1),
         box('cradle_r', (0.5, 1.2, 1.5), loc=(-2.85, 0, 1.8), color='police', bev=0.08, seg=1)]
    for s in (-1, 1):
        p += [cyl(f'hl{s}', 0.18, 0.12, loc=(f - 0.02, s * 0.96, 1.38), color='glow', rot=(0, math.pi / 2, 0), seg=14, bev=0.03, bseg=1),
              box(f'guard{s}', (2.5, 0.5, 0.1), loc=(-2.2, s * 0.98, 1.2), color='hazard', bev=0.03, seg=1)]
        for x in (2.7, -1.6, -2.8):
            p += toy_wheel(f'w{s}{x}', 0.55, 0.45, x, s * (W / 2 - (0.1121 if s > 0 else 0.0841)), cap='hazard')
    root = join(p, 'cement_truck')
    # drum: every ring is turned a little further, so the painted blue bands spiral cleanly round it
    prof = [(0.35, -2.2), (0.9, -1.4), (1.255, -0.4), (1.3265, 0.2), (1.2083, 0.9), (0.7, 1.7), (0.45, 2.0), (0.45, 2.2)]
    n = 24
    rings = [[(r * math.cos(a), r * math.sin(a), z) for a in (2 * math.pi * i / n + (z - 0.2) * 0.55 for i in range(n))] for r, z in prof]
    drum = loft('drum', rings, lambda i, j: 'steel' if i > 5 else ('police', 'white')[(j // 4) % 2], caps=('white', 'ink'))
    drum.rotation_mode = 'ZYX'  # spin about the drum's own axis (XYZ order swung the tilted drum round like a propeller)
    drum.location, drum.rotation_euler = (-1.0, 0, 2.55), (0, -math.pi / 2 + 0.25, 0)
    parent(drum, root)
    finish(root, tier=4.222, mass=40.762, kind='unit', unit='cement', lod=[0.5, 0.34])
    root['height'] = 4.354
    spin(drum, 'Z', frames=48, name='drum')
    return root
