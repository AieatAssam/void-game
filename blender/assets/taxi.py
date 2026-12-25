from kit import *


DETAIL = 1.0


def build():
    # checker band painted into the doors and fenders (raised blocks here read as a ragged row of dots from above)
    s = 0.24
    cuts = [round((i - 5) * s, 3) for i in range(11)]
    p = car(4.3, 2.0, 'butter', tyre=0.4108, roof='butter', cuts=cuts,
            side=lambda x, k: None if abs(x) > 5 * s else ('ink', 'white')[(int(x / s + 50) + k) % 2])
    p += [box('signbase', (0.5, 0.86, 0.08), loc=(-0.3, 0, car_top() + 0.03), color='butter', bev=0.02, seg=1),  # body colour: a dark base edge shows as a dashed line behind the sign
          box('sign', (0.32, 0.74, 0.25), loc=(-0.3, 0, car_top() + 0.18), color='glow', bev=0.07, seg=2)]
    return finish(join(p, 'taxi'), mass=8.592, lod=[0.5, 0.36])
