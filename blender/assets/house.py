from kit import *


DETAIL = 1.0


def build():
    W, D, H = 6.0, 5.0, 3.4
    p = [box('walls', (D, W, H), loc=(0, 0, H / 2), color='cream', bev=0.12),
         box('plinth', (D + 0.2, W + 0.2, 0.35), loc=(0, 0, 0.175), color='clay', bev=0.08),
         prism('roof', W + 0.8, D + 0.6, 2.3, loc=(0, 0, H - 0.05), color='roof_tile', bev=0.1),
         box('chimney', (0.7, 0.7, 1.8), loc=(-1.0, 1.6, H + 1.4), color='brick_wall', bev=0.08),
         box('chimcap', (0.9, 0.9, 0.15), loc=(-1.0, 1.6, H + 2.3), color='ink', bev=0.04),
         box('door', (0.12, 1.1, 2.0), loc=(D / 2 + 0.02, 0, 1.2), color='teal', bev=0.05),
         sphere('knob', 0.06, loc=(D / 2 + 0.1, 0.35, 1.2), color='hazard', seg=8),
         box('step', (0.7, 1.6, 0.2), loc=(D / 2 + 0.35, 0, 0.1), color='concrete', bev=0.05),
         prism('porch', 1.8, 0.9, 0.5, loc=(D / 2 + 0.3, 0, 2.35), color='roof_tile', bev=0.05)]
    p += [cyl('antenna', 0.04, 1.6, loc=(0.8, -1.2, H + 1.2), color='steel', seg=8, bev=0),
          box('ant1', (0.04, 1.0, 0.04), loc=(0.8, -1.2, H + 2.5), color='steel', bev=0, seg=1),
          box('ant2', (0.04, 0.7, 0.04), loc=(0.8, -1.2, H + 2.25), color='steel', bev=0, seg=1),
          box('gutter_l', (D + 0.7, 0.12, 0.12), loc=(0, W / 2 + 0.38, H - 0.05), color='white', bev=0.03),
          box('gutter_r', (D + 0.7, 0.12, 0.12), loc=(0, -W / 2 - 0.38, H - 0.05), color='white', bev=0.03),
          box('mat', (0.5, 1.0, 0.03), loc=(D / 2 + 0.55, 0, 0.215), color='red', bev=0.01)]
    # Sit the courses on the roof pitch and cap the seam.
    pitch = math.atan2(2.3, (W + 0.8) / 2)
    p.append(box('cap', (D + 0.64, 0.19, 0.16), loc=(0, 0, H + 2.21), color='terracotta', bev=0.04, seg=1))
    for side in (-1, 1):
        for i in range(1, 5):
            y = i * 0.73
            p.append(box('course', (D + 0.58, 0.09, 0.055), loc=(0, side * y, H + 2.25 - y * math.tan(pitch)),
                         color='roof_tile', bev=0, rot=(-side * pitch, 0, 0)))
        # A light sash against recessed blue glass, with painted shutters on the street face.
        for x, offset, z in [(D / 2, 1.65, 1.6), (-D / 2, 1.25, 1.7)]:
            p.append(box('sash', (0.05, 0.055, 1), loc=(math.copysign(D / 2 + 0.13, x), side * offset, z), color='white', bev=0))
        for edge in (-1, 1):
            p.append(box('shutter', (0.09, 0.24, 1.04), loc=(D / 2 + 0.06, side * 1.65 + edge * 0.61, 1.6),
                         color='teal', bev=0.02, seg=1))
            p.append(box('sash', (0.055, 0.05, 1), loc=(edge * 1.05, side * (W / 2 + 0.13), 1.7), color='white', bev=0))
    p += window_grid(D / 2, 0, 1.6, 0.9, 1.0, 2, 1, 2.4, 0, '+x', color='glass')
    p += window_grid(-D / 2, 0, 1.7, 0.9, 1.0, 2, 1, 1.6, 0, '-x', color='glass')
    for s in (-1, 1):
        p += window_grid(0, s * W / 2, 1.7, 0.9, 1.0, 2, 1, 1.2, 0, '+y' if s > 0 else '-y', color='glass')
    for s in (-1.2, 1.2):
        p.append(box(f'fbox{s}', (0.3, 1.1, 0.25), loc=(D / 2 + 0.15, s * 1.0 + (0.2 if s > 0 else -0.2), 0.95), color='clay', bev=0.04))
        for k in range(4):
            p.append(sphere(f'f{s}{k}', 0.12, loc=(D / 2 + 0.2, s * 1.0 + (0.2 if s > 0 else -0.2) - 0.4 + k * 0.27, 1.14), color=('pink', 'butter')[k % 2], seg=8))
    return finish(join(p, 'house'))
