from lib import *


DETAIL = 1.0


def build():
    # few, fat parts: there are ~230 lamps in a town and past 15 m only the LODs are drawn, so the shade must survive them
    p = [lathe('pole', [(0.2, 0.0), (0.2, 0.09), (0.11, 0.17), (0.09, 0.42), (0.06, 0.5), (0.07, 2.93), (0.0, 2.98)], color='navy', seg=6),
         tube('arm', (0, 0, 2.86), (0.5, 0, 2.94), r=0.045, color='navy', seg=6),
         lathe('shade', [(0.0, 3.1), (0.12, 3.06), (0.25, 2.89)], loc=(0.55, 0, -0.08), color='navy', seg=10),
         lathe('ring', [(0.25, 2.815), (0.264, 2.755), (0.2, 2.74)], loc=(0.55, 0, 0), color='gold', seg=12),
         lathe('bulb', [(0.2, 2.76), (0.13, 2.7), (0.0, 2.68)], loc=(0.55, 0, 0), color='glow', seg=10),
         lathe('collar', [(0.1, 0.38), (0.11, 0.43), (0.08, 0.52)], color='gold', seg=6)]
    return finish(join(p, 'lamp'), tier=0.3, mass=0.1, lod=[0.53, 0.43])
