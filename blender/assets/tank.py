"""Response unit (heat 4). Child 'turret' is aimed by the game; 'fire' clip recoils the barrel."""
from kit import *


DETAIL = 1.0


def star(name, r, loc, rot, color='white', thick=0.05):
    """Fat raised star; its centre is peaked so it still reads as a star when decimated."""
    vs = [(0, 0, thick), (0, 0, -0.02)]
    for i in range(10):
        a = math.pi / 2 + i * math.pi / 5
        rr = r if i % 2 == 0 else r * 0.45
        vs.append((rr * math.cos(a), rr * math.sin(a), 0))
    fs = [(0, i + 2, (i + 1) % 10 + 2) for i in range(10)] + [(1, (i + 1) % 10 + 2, i + 2) for i in range(10)]
    return mesh(name, vs, fs, color, loc, rot)


def track(name, y0, y1, L):
    """Track run: a stadium outline with painted (flush) treads."""
    pts, n = [], 7
    r = 0.55
    for cx, a0 in ((L / 2 - r, -math.pi / 2), (-L / 2 + r, math.pi / 2)):
        pts += [(cx + r * math.cos(a0 + math.pi * i / n), 0.6 + 0.6 * math.sin(a0 + math.pi * i / n)) for i in range(n + 1)]
        if cx > 0:
            pts += [(cx - (2 * cx) * i / 10, 1.2) for i in range(1, 10)]
        else:
            pts += [(cx - (2 * cx) * i / 10, 0.0) for i in range(1, 10)]
    ins = lambda k: [(x * (1 - 0.05 * k / 3.1), 0.6 + (z - 0.6) * (1 - 0.14 * k)) for x, z in pts]
    ys = [(y0, 1), (y0 + 0.08, 0), (y1 - 0.08, 0), (y1, 1)]
    rings = [[(x, y, z) for x, z in ins(k)] for y, k in ys]
    return loft(name, rings, lambda i, j: ('ink', 'asphalt_lt')[j % 2] if i == 1 else 'ink', caps=('ink', 'ink'))


def build():
    L, W = 6.2, 3.4
    # hull and sloped glacis in one shell, then skirts over the tracks
    p = [shell_x('hull', -L / 2 + 0.3, L / 2 - 0.45, [(0.9, 0.85), (1.15, 0.95), (1.2, 1.35), (1.2, 1.7), (1.05, 1.84), (0, 1.86)], lambda x, k: 'olive', rnd=0.5, caps=('olive', 'olive')),
         box('exhaust', (0.6, 1.5, 0.26), loc=(-L / 2 + 0.75, 0, 1.9), color='ink', bev=0.08, seg=1),
         star('deckstar', 0.42, (L / 2 - 0.98, 0, 1.87), (0, 0, -math.pi / 2))]
    for s in (-1, 1):
        y = s * (W / 2 - 0.45)
        p += [track(f'tread{s}', y - 0.45, y + 0.45, L),
              box(f'guard{s}', (L + 0.1, 1.0, 0.16), loc=(0, y, 1.27), color='olive', bev=0.05, seg=1),
              box(f'bin{s}', (1.5, 0.5, 0.34), loc=(-1.6, s * (W / 2 - 0.42), 1.5), color='olive', bev=0.08, seg=1),
              cyl(f'lamp{s}', 0.14, 0.14, loc=(L / 2 - 0.5, s * 1.0, 1.5), color='glow_white', seg=10, rot=(0, math.pi / 2, 0), bev=0)]
        for i in range(5):
            p.append(lathe(f'rw{s}{i}', [(0.36, -0.1), (0.36, 0.03), (0.28, 0.045), (0.24, 0.0), (0.1, 0.0), (0.08, 0.05), (0.0, 0.05)], loc=(-2.2 + i * 1.1, s * (W / 2), 0.52),
                           color='olive', seg=12, rot=(-s * math.pi / 2, 0, 0)))
    root = join(p, 'tank')
    t = [lathe('dome', [(1.22, -0.02), (1.24, 0.16), (1.12, 0.52), (0.86, 0.8), (0.5, 0.92), (0.0, 0.94)], color='olive', seg=20),
         lathe('hatch', [(0.42, 0.8), (0.42, 1.04), (0.36, 1.1), (0.0, 1.1)], loc=(-0.3, 0.3, 0), color='olive', seg=14),
         box('hatchbar', (0.12, 0.5, 0.08), loc=(-0.3, 0.3, 1.12), color='ink', bev=0.02, seg=1),
         box('mantlet', (0.56, 0.86, 0.6), loc=(1.2, 0, 0.45), color='olive', bev=0.15, seg=2),
         cyl('antenna', 0.04, 1.42, loc=(-0.9, -0.5, 0.6), r2=0.025, color='ink', seg=6, bev=0),
         sphere('antennatip', 0.07, loc=(-0.9, -0.5, 1.99), color='siren_red', seg=8)]
    for v in t[0].data.vertices:
        v.co.x *= 1.12
    for s in (-1, 1):
        t.append(star(f'tstar{s}', 0.32, (0.0, s * 1.17, 0.36), (-s * (math.pi / 2 - 0.33), 0, 0 if s < 0 else math.pi)))
    turret = join(t, 'turret')
    barrel = join([lathe('tube', [(0.2, 0.0), (0.2, 0.7), (0.16, 0.76), (0.16, 2.42)], color='olive', seg=12, rot=(0, math.pi / 2, 0)),
                   lathe('muzzle', [(0.16, 2.38), (0.25, 2.42), (0.25, 2.82), (0.2, 2.85), (0.11, 2.85), (0.1, 2.6), (0.0, 2.6)], color='ink', seg=12, rot=(0, math.pi / 2, 0))], 'barrel')
    turret.location = (-0.3, 0, 1.85)
    barrel.location = (1.2, 0, 2.3)
    parent(turret, root)
    parent(barrel, turret)
    finish(root, tier=3.6, mass=39.413, kind='unit', unit='tank', lod=[0.5, 0.34])
    keys(barrel, 'location', [(0, barrel.location.copy()), (2, barrel.location + Vector((-0.6, 0, 0))), (14, barrel.location.copy())], name='fire')
    return root
