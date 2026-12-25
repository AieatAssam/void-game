"""Plaza fountain. 'water' clip bobs the jets."""
from kit import *


DETAIL = 1.0


def build():
    # a scalloped two-tier stone fountain: round basin with a cream coping, fluted stem, water falling from the bowl
    p = [lathe('basin', [(2.2, 0.0), (2.3, 0.08), (2.26, 0.2), (2.22, 0.44)], color='concrete', seg=36),
         lathe('coping', [(2.22, 0.44), (2.3, 0.48), (2.3, 0.56), (2.24, 0.62), (2.0, 0.62), (1.94, 0.56), (1.94, 0.3)], color='cream', seg=36),
         cyl('pool', 1.96, 0.06, loc=(0, 0, 0.41), color='water', seg=36, bev=0),
         lathe('column', [(0.62, 0.36), (0.6, 0.56), (0.34, 0.68), (0.25, 1.1), (0.3, 1.42), (0.42, 1.5)], color='concrete', seg=16),
         lathe('bowl', [(0.3, 1.45), (0.62, 1.53), (0.92, 1.7), (1.02, 1.84), (1.0, 1.92), (0.86, 1.92), (0.82, 1.82)], color='cream', seg=28),
         cyl('bowlwater', 0.84, 0.06, loc=(0, 0, 1.8), color='water', seg=28, bev=0),
         lathe('top', [(0.26, 1.84), (0.16, 1.98), (0.12, 2.28), (0.26, 2.42), (0.24, 2.5), (0.0, 2.5)], color='concrete', seg=14)]
    root = join(p, 'fountain')
    # jet, six curved spouts from the bowl's lip into the pool, each with its ring of foam
    w = [lathe('jet', [(0.1, 2.46), (0.07, 2.8), (0.13, 2.98), (0.2, 3.08), (0.14, 3.18), (0.0, 3.2)], color='white', seg=10)]
    for i in range(6):
        a = i * math.pi / 3 + math.pi / 6
        c, s = math.cos(a), math.sin(a)
        prof = [(0.94, 1.93), (1.12, 1.96), (1.27, 1.78), (1.38, 1.3), (1.44, 0.4)]
        rings = [[(c * (d + 0.055 * math.cos(b)) - s * 0.1 * math.sin(b), s * (d + 0.055 * math.cos(b)) + c * 0.1 * math.sin(b), z)
                  for b in (k * math.pi / 3 for k in range(6))] for d, z in prof]
        w += [loft(f'spout{i}', rings, lambda i_, j: 'white', caps=('white', None)),
              sphere(f'foam{i}', 0.26, loc=(c * 1.45, s * 1.45, 0.48), color='white', seg=10, scale=(1, 1, 0.38))]
    water = join(w, 'water')
    parent(water, root)
    finish(root, tier=2.3, mass=27.068, lod=[0.5, 0.42])
    keys(water, 'scale', [(0, (1, 1, 1)), (12, (1.05, 1.05, 1.08)), (24, (1, 1, 1))], name='water')
    return root
