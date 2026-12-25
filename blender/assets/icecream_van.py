from kit import *


DETAIL = 1.0


def build():
    L, W = 5.0, 2.3
    h = W / 2
    prof = [(h - 0.18, 0.45), (h - 0.02, 0.5), (h + 0.02, 0.62), (h + 0.02, 0.84), (h - 0.02, 0.92), (h - 0.02, 2.02), (h - 0.03, 2.28), (h - 0.1, 2.48),
            (h - 0.3, 2.6), (0, 2.65)]
    peach = lambda x, k: ('ink', 'pink', 'pink', 'pink', 'peach', 'white', 'white', 'white', 'white')[k]
    p = [shell_x('body', -L / 2, 1.1, prof, peach, rnd=0.26, caps=('peach', 'peach')),
         # bonnet and cab in one shell: pink skirt, peach body, dark wrap-round glass, white roof
         shell_z('cab', [(0.45, 0.6, 2.42, h - 0.1), (0.55, 0.6, 2.5, h), (0.84, 0.6, 2.52, h), (1.12, 0.6, 2.5, h - 0.01), (1.24, 0.6, 2.4, h - 0.05),
                         (1.34, 0.6, 2.05, h - 0.09), (1.86, 0.6, 1.72, h - 0.16), (1.97, 0.6, 1.68, h - 0.17), (2.02, 0.6, 1.5, h - 0.34)],
                 lambda i, k: 'pink' if i < 2 else 'glass' if i == 5 and k in (0, 4, 6) else 'white' if i > 5 else 'peach', xm=0.8, corner=0.22, caps=('ink', 'white')),
         box('window', (1.8, 0.12, 0.8), loc=(-0.6, -h + 0.0, 1.8), color='glow', bev=0.04, seg=1),
         box('ledge', (1.96, 0.34, 0.1), loc=(-0.6, -h - 0.12, 1.38), color='white', bev=0.03, seg=1),
         cyl('stand', 0.24, 0.24, loc=(-0.6, 0, 2.6), color='white', seg=12, bev=0.04, bseg=1),
         lathe('cone', [(0.1, 2.8), (0.3, 3.32), (0.45, 3.85), (0.53, 3.92), (0.53, 4.05), (0.4, 4.1)], color='clay', seg=14, loc=(-0.6, 0, 0)),
         sphere('scoop', 0.56, loc=(-0.6, 0, 4.33), color='pink', seg=16, scale=(1, 1, 0.9)),
         sphere('scoop2', 0.4, loc=(-0.6, 0, 4.86), color='mint', seg=14),
         sphere('cherry', 0.13, loc=(-0.6, 0, 5.24), color='red', seg=10)]
    for i in range(5):  # striped awning in one run of fat slats
        p.append(box(f'awn{i}', (0.4, 0.5, 0.08), loc=(-1.4 + i * 0.4, -h - 0.1927, 2.35), color=('pink', 'white')[i % 2], bev=0, rot=(0.35, 0, 0)))
    for s in (-1, 1):
        p += [box(f'bump{s}', (0.24, W * 0.94, 0.26), loc=(s * (L / 2 - 0.02), 0, 0.52), color='pearl', bev=0.07, seg=2),
              cyl(f'hl{s}', 0.18, 0.1, loc=(L / 2 - 0.05, s * 0.74, 0.98), color='glow', rot=(0, math.pi / 2, 0), seg=14, bev=0.03, bseg=1),
              box(f'tl{s}', (0.1, 0.3, 0.2), loc=(-L / 2 + 0.0, s * 0.86, 1.05), color='siren_red', bev=0.03, seg=1)]
        for x in (1.5, -1.6):
            p += toy_wheel(f'w{s}{x}', 0.45, 0.36, x, s * (h - 0.0891), cap='red')
    return finish(join(p, 'icecream_van'), tier=2.6, mass=31.694, lod=[0.5, 0.32])
