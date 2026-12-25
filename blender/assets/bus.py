from kit import *


DETAIL = 1.0


def build():
    # one lofted coach body: ink skirt, teal sides with a cream stripe, dark window band between cream posts, cream roof
    L, W, z0 = 10.5, 2.6, 0.5
    h = W / 2
    posts = [-4.5 + i * 1.45 for i in range(7)]
    prof = [(h - 0.2, z0), (h - 0.04, z0 + 0.05), (h, z0 + 0.22), (h, z0 + 0.62), (h, z0 + 0.86), (h - 0.02, z0 + 1.2), (h - 0.05, z0 + 2.08),
            (h - 0.06, z0 + 2.28), (h - 0.14, z0 + 2.48), (h - 0.34, z0 + 2.6), (h - 0.62, z0 + 2.65), (0, z0 + 2.67)]

    def skin(x, k):
        if k == 5:
            return 'cream' if abs(x) > 5.0 or any(abs(x - c) < 0.08 for c in posts) else 'glass'
        return ('ink', 'ink', 'teal', 'cream', 'teal', None, 'cream', 'cream', 'cream', 'cream', 'white')[k]
    p = [shell_x('body', -L / 2, L / 2, prof, skin, cuts=[-5.0, 5.0] + [c + d for c in posts for d in (-0.08, 0.08)], rnd=0.24, caps=('teal', 'teal')),
         box('screen', (0.16, 2.2, 1.06), loc=(L / 2 - 0.03, 0, z0 + 1.55), color='glass', bev=0.06, seg=1),
         box('back', (0.16, 1.9, 0.8), loc=(-L / 2 + 0.03, 0, z0 + 1.65), color='glass', bev=0.06, seg=1),
         box('sign', (0.12, 1.7, 0.32), loc=(L / 2 + 0.0, 0, z0 + 2.3), color='glow', bev=0.05, seg=1),
         box('grille', (0.12, 1.2, 0.2), loc=(L / 2, 0, z0 + 0.62), color='ink', bev=0.04, seg=1),
         box('ac', (2.6, 1.6, 0.36), loc=(-2.6, 0, z0 + 2.81), color='white', bev=0.06, seg=1),
         box('door', (1.16, 0.12, 1.95), loc=(3.8, -h + 0.01, z0 + 1.2), color='ink', bev=0.03, seg=1)]
    for s in (-1, 1):
        p += [box(f'bump{s}', (0.24, W * 0.96, 0.28), loc=(s * (L / 2 - 0.02), 0, z0 + 0.2), color='pearl', bev=0.08, seg=2),
              cyl(f'fan{s}', 0.46, 0.06, loc=(-2.6 + s * 0.62, 0, z0 + 2.98), color='asphalt_lt', seg=16, bev=0),
              box(f'leaf{s}', (0.42, 0.06, 1.5), loc=(3.8 + s * 0.26, -h - 0.045, z0 + 1.28), color='glass', bev=0.015, seg=1),
              box(f'hatch{s}', (0.9, 0.9, 0.12), loc=(2.4 + s * 1.2, 0, z0 + 2.68), color='concrete', bev=0.03, seg=1),
              box(f'hglass{s}', (0.62, 0.62, 0.06), loc=(2.4 + s * 1.2, 0, z0 + 2.73), color='glass', bev=0.015, seg=1),
              box(f'mirror{s}', (0.16, 0.34, 0.36), loc=(L / 2 - 0.12, s * (h + 0.12), z0 + 1.9), color='ink', bev=0.05, seg=1),
              cyl(f'hl{s}', 0.18, 0.12, loc=(L / 2 - 0.04, s * 0.92, z0 + 0.62), color='glow', rot=(0, math.pi / 2, 0), seg=14, bev=0.03, bseg=1),
              box(f'tl{s}', (0.12, 0.36, 0.3), loc=(-L / 2 + 0.01, s * 0.98, z0 + 0.66), color='siren_red', bev=0.04, seg=1)]
        for x in (3.6, -2.6, -3.8):
            p += toy_wheel(f'w{s}{x}', 0.55, 0.4, x, s * (h - 0.12))
    return finish(join(p, 'bus'), tier=5.35, mass=48.181, lod=[0.5, 0.34])
